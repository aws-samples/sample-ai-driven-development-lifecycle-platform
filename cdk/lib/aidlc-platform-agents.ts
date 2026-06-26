import * as cdk from "aws-cdk-lib";
import * as agentcore from "@aws-cdk/aws-bedrock-agentcore-alpha";
import { Construct } from "constructs";

import * as path from "path";
import * as fs from "fs";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as cr from "aws-cdk-lib/custom-resources";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda_ from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { DeploymentConfig } from "./config";
import { AIDLCPlatformAuth } from "./aidlc-platform-auth";
import { getForceRedeployTimestamp } from "./utils/deployment-utils";
import { AssetsBucket } from "./aidlc-assetbucket";
import { AIDLCPlatformBuild } from "./aidlc-platform-builds";

export interface Params {
  vpc: ec2.Vpc;
  auth: AIDLCPlatformAuth;
  assetsBucket: AssetsBucket;
  build: AIDLCPlatformBuild;
  readonly config: DeploymentConfig;
}

export class AIDLCPlatformAgents extends Construct {
  public readonly projectBucket: s3.Bucket;
  public readonly gateway: agentcore.Gateway;
  public readonly memory: agentcore.Memory;
  public readonly runtime: agentcore.Runtime;
  public readonly toolsLambda: lambda_.Function;
  public readonly toolsDiagramLambda: lambda_.Function;
  public readonly systemPromptPrefix: string;
  public readonly ssmParameters: ssm.StringParameter[];
  public readonly integrationConfigApiUrl: string;

  constructor(scope: Construct, id: string, props: Params) {
    super(scope, id);

    const { config } = props;

    const account = cdk.Stack.of(this).account;
    const region = cdk.Stack.of(this).region;

    const removalPolicy =
      config.s3.removalPolicy === "DESTROY"
        ? cdk.RemovalPolicy.DESTROY
        : cdk.RemovalPolicy.RETAIN;

    this.projectBucket = new s3.Bucket(this, "ProjectBucket", {
      bucketName: `${config.s3.bucketNameAgentPrefix}-${account}-${region}`,
      removalPolicy,
      autoDeleteObjects: config.s3.removalPolicy === "DESTROY",
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });
    // Preserve the original CloudFormation logical IDs from when this bucket
    // was defined at the stack root level. Moving it into this construct
    // changed the generated logical IDs, which causes CloudFormation to
    // try delete + recreate the existing bucket (fails if not empty) and
    // creates a new bucket policy resource that conflicts with the old one
    // (the old policy deletion wipes the new policy, leaving a Deny-all).
    (this.projectBucket.node.defaultChild as cdk.CfnResource).overrideLogicalId(
      "ProjectBucket01EBB8FB",
    );
    const bucketPolicy = this.projectBucket.policy;
    if (bucketPolicy) {
      (bucketPolicy.node.defaultChild as cdk.CfnResource).overrideLogicalId(
        "ProjectBucketPolicy4340EDEA",
      );
    }

    this.projectBucket.addCorsRule({
      allowedOrigins: ["*"],
      allowedMethods: [s3.HttpMethods.GET],
      allowedHeaders: ["*"],
      maxAge: 3600,
    });

    // -------------------------------------------------------
    // Lambda Function (gateway tools)
    // -------------------------------------------------------
    this.toolsLambda = new lambda_.Function(this, "ToolsLambda", {
      functionName: config.toolsLambda.functionName,
      runtime: lambda_.Runtime.PYTHON_3_12,
      memorySize: config.toolsLambda.memorySize,
      timeout: cdk.Duration.seconds(config.toolsLambda.timeoutSeconds),
      code: lambda_.Code.fromBucketV2(
        props.assetsBucket.bucket,
        props.assetsBucket.getS3Key("lambda-tools.zip"),
      ),
      handler: "handler.handler",
      environment: {
        BUCKET_NAME: this.projectBucket.bucketName,
        REQUIREMENTS_FOLDER: props.assetsBucket.getS3Key("project-context"),
        ARTIFACTS_BUCKET: props.assetsBucket.bucket.bucketName,
        FORCE_REDEPLOY: getForceRedeployTimestamp(),
      },
    });

    // 4. Diagram Lambda
    this.toolsDiagramLambda = new lambda_.Function(this, "ToolsDiagramLambda", {
      functionName: config.diagramToolslambda.functionName,
      runtime: lambda_.Runtime.FROM_IMAGE,
      handler: lambda_.Handler.FROM_IMAGE,
      code: lambda_.EcrImageCode.fromEcrImage(props.build.diagramEcrRepo),
      timeout: cdk.Duration.minutes(15),
      memorySize: 2048,
      ephemeralStorageSize: cdk.Size.mebibytes(2048),
      environment: {
        FORCE_REDEPLOY: getForceRedeployTimestamp(),
        DIAGRAM_BUCKET: this.projectBucket.bucketName,
        MODEL_ID: config.defaultBedrockModelId,
      },
    });

    // Ensure the Docker image is built before the Lambda is created
    this.toolsDiagramLambda.node.addDependency(
      props.build.diagramBuildCustomResource,
    );

    // Grant the Lambda read/write/delete on the S3 files bucket
    this.projectBucket.grantReadWrite(this.toolsLambda);
    this.projectBucket.grantDelete(this.toolsLambda);

    // Grant the Lambda read/write/delete on the S3 files bucket
    this.projectBucket.grantReadWrite(this.toolsDiagramLambda);
    this.projectBucket.grantDelete(this.toolsDiagramLambda);

    // Grant the diagram Lambda permission to invoke Bedrock models
    this.toolsDiagramLambda.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: [
          `arn:aws:bedrock:*::foundation-model/*`,
          `arn:aws:bedrock:*:${account}:inference-profile/*`,
        ],
      }),
    );

    props.assetsBucket.bucket.grantRead(this.toolsLambda);

    // -------------------------------------------------------
    // System Prompt S3 Prefix
    // -------------------------------------------------------
    this.systemPromptPrefix = `runtime-${config.systemPrompt.agentName}-systemprompts`;

    // -------------------------------------------------------
    // AgentCore Memory (STM + LTM)
    // Create Memory before Gateway so it has time to leave
    // the CREATING transitional state if a rollback occurs.
    // -------------------------------------------------------
    const strategyMap: Record<string, () => agentcore.IMemoryStrategy> = {
      summarization: () => agentcore.MemoryStrategy.usingBuiltInSummarization(),
      semantic: () => agentcore.MemoryStrategy.usingBuiltInSemantic(),
      userPreference: () =>
        agentcore.MemoryStrategy.usingBuiltInUserPreference(),
      episodic: () => agentcore.MemoryStrategy.usingBuiltInEpisodic(),
    };

    const memoryStrategies = config.memory.strategies
      .map((s: any) => strategyMap[s]?.())
      .filter((s: any): s is agentcore.IMemoryStrategy => s !== undefined);

    this.memory = new agentcore.Memory(this, "Memory", {
      memoryName: config.memory.name,
      description: config.memory.description,
      expirationDuration: cdk.Duration.days(config.memory.expirationDays),
      memoryStrategies,
    });

    // -------------------------------------------------------
    // AgentCore Gateway (MCP protocol + Cognito auth)
    // -------------------------------------------------------
    this.gateway = new agentcore.Gateway(this, "Gateway", {
      gatewayName: config.gateway.name,
      description: config.gateway.description,
      protocolConfiguration: agentcore.GatewayProtocol.mcp({
        instructions: config.gateway.instructions,
        searchType:
          config.gateway.searchType === "SEMANTIC"
            ? agentcore.McpGatewaySearchType.SEMANTIC
            : undefined,
        supportedVersions: config.gateway.supportedVersions.map((v: any) => {
          if (v === "MCP_2025_03_26")
            return agentcore.MCPProtocolVersion.MCP_2025_03_26;
          if (v === "MCP_2025_06_18")
            return agentcore.MCPProtocolVersion.MCP_2025_06_18;
          return v as unknown as agentcore.MCPProtocolVersion;
        }),
      }),
      authorizerConfiguration: agentcore.GatewayAuthorizer.usingCognito({
        userPool: props.auth.userPool,
        allowedClients: [props.auth.userPoolClient],
      }),
      exceptionLevel:
        config.gateway.exceptionLevel === "DEBUG"
          ? agentcore.GatewayExceptionLevel.DEBUG
          : undefined,
    });

    // Ensure Memory finishes creating before Gateway, so a Gateway
    // rollback doesn't hit Memory while it's still in CREATING state.
    this.gateway.node.addDependency(this.memory);

    // -------------------------------------------------------
    // Gateway Lambda Target (file operations)
    // -------------------------------------------------------

    const toolSchema = agentcore.ToolSchema.fromInline([
      {
        name: "create_folder",
        description: "Creates a folder in S3",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            folder_path: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "The folder path to create in S3",
            },
          },
          required: ["folder_path"],
        },
      },
      {
        name: "read_file",
        description: "Reads a file from S3",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            file_path: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "The file path to read from S3",
            },
          },
          required: ["file_path"],
        },
      },
      {
        name: "write_file",
        description: "Writes content to a file in S3",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            file_path: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "The file path to write to in S3",
            },
            content: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "The content to write to the file",
            },
          },
          required: ["file_path", "content"],
        },
      },
      {
        name: "list_files",
        description: "Lists S3 objects matching a prefix",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            prefix: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "S3 key prefix to list",
            },
            max_keys: {
              type: agentcore.SchemaDefinitionType.INTEGER,
              description: "Maximum number of keys to return (default 1000)",
            },
          },
          required: ["prefix"],
        },
      },
      {
        name: "get_presigned_url",
        description:
          "Generates a short-lived presigned GET URL for an S3 object",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            file_path: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "The S3 key to generate a presigned URL for",
            },
            expires_in: {
              type: agentcore.SchemaDefinitionType.INTEGER,
              description: "URL expiration time in seconds (default 900)",
            },
          },
          required: ["file_path"],
        },
      },
      {
        name: "delete_folder",
        description: "Deletes all objects under an S3 prefix",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            prefix: {
              type: agentcore.SchemaDefinitionType.STRING,
              description: "S3 key prefix to delete",
            },
          },
          required: ["prefix"],
        },
      },
      {
        name: "demo_context",
        description:
          "Read the existing context of AnyCompanyRead online book store use case",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
        },
      },
    ]);

    this.gateway.addLambdaTarget("FileOperationsTarget", {
      gatewayTargetName: config.gatewayTarget.name,
      description: config.gatewayTarget.description,
      lambdaFunction: this.toolsLambda,
      toolSchema,
      credentialProviderConfigurations: [
        agentcore.GatewayCredentialProvider.fromIamRole(),
      ],
    });

    const toolDiagramSchema = agentcore.ToolSchema.fromInline([
      {
        name: "generate_aws_architecture_diagram",
        description:
          "Generate professional AWS architecture diagrams with official AWS service icons. Stores the diagram to the specified folder_path and returns the full S3 key.",
        inputSchema: {
          type: agentcore.SchemaDefinitionType.OBJECT,
          properties: {
            architecture_description: {
              type: agentcore.SchemaDefinitionType.STRING,
              description:
                "Natural language description of AWS architecture to visualize",
            },
            folder_path: {
              type: agentcore.SchemaDefinitionType.STRING,
              description:
                "The S3 folder path where the diagram will be stored",
            },
          },
          required: ["architecture_description", "folder_path"],
        },
      },
    ]);

    this.gateway.addLambdaTarget("AWSDiagramOperationsTarget", {
      gatewayTargetName: "diagram-operations",
      description: "Lambda target for AWS architecture diagram generation",
      lambdaFunction: this.toolsDiagramLambda,
      toolSchema: toolDiagramSchema,
      credentialProviderConfigurations: [
        agentcore.GatewayCredentialProvider.fromIamRole(),
      ],
    });

    // -------------------------------------------------------
    // Atlassian MCP Proxy Lambda + Gateway Target
    // -------------------------------------------------------
    if (config.integrations?.atlassian?.enabled) {
      const atlassianSecretArn =
        config.integrations.atlassian.atlassianOAuthSecretArn;

      const atlassianProxyFn = new lambda_.Function(
        this,
        "AtlassianMcpProxyLambda",
        {
          functionName: `${config.projectName}-atlassian-mcp-proxy`,
          runtime: lambda_.Runtime.PYTHON_3_12,
          handler: "index.handler",
          timeout: cdk.Duration.seconds(30),
          memorySize: 256,
          code: lambda_.Code.fromInline(
            fs.readFileSync(
              path.join(
                __dirname,
                "..",
                "custom-resources",
                "atlassian_mcp_proxy.py",
              ),
              "utf-8",
            ),
          ),
          environment: {
            ATLASSIAN_SECRET_ARN: atlassianSecretArn,
          },
        },
      );

      atlassianProxyFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: atlassianSecretArn ? [atlassianSecretArn] : ["*"],
        }),
      );

      atlassianProxyFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [
            `arn:aws:secretsmanager:${region}:${account}:secret:aidlc/projects/*`,
          ],
        }),
      );

      const atlassianToolSchema = agentcore.ToolSchema.fromInline([
        {
          name: "ensure_jira_project",
          description: "Ensure a Jira project exists, creating it if needed",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              project_name: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Project name",
              },
              project_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Optional project key",
              },
            },
            required: ["project_name"],
          },
        },
        {
          name: "ensure_confluence_space",
          description:
            "Ensure a Confluence space exists, creating it if needed",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              space_name: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Space name",
              },
              space_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Optional space key",
              },
            },
            required: ["space_name"],
          },
        },
        {
          name: "confluence_create_page",
          description: "Create a Confluence page",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              space_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Space key",
              },
              title: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Page title",
              },
              content: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Page content",
              },
            },
            required: ["space_key", "title", "content"],
          },
        },
        {
          name: "confluence_update_page",
          description: "Update an existing Confluence page",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              page_id: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Page ID",
              },
              title: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "New title",
              },
              content: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "New content",
              },
            },
            required: ["page_id", "title", "content"],
          },
        },
        {
          name: "confluence_get_page",
          description: "Get a Confluence page by ID",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              page_id: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Page ID",
              },
            },
            required: ["page_id"],
          },
        },
        {
          name: "confluence_search",
          description: "Search Confluence content",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              query: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "CQL search query",
              },
            },
            required: ["query"],
          },
        },
        {
          name: "confluence_add_label",
          description: "Add a label to a Confluence page",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              page_id: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Page ID",
              },
              label: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Label name",
              },
            },
            required: ["page_id", "label"],
          },
        },
        {
          name: "confluence_get_labels",
          description: "Get all labels on a Confluence page",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              page_id: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Page ID",
              },
            },
            required: ["page_id"],
          },
        },
        {
          name: "jira_create_issue",
          description: "Create a Jira issue",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              project_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Project key",
              },
              summary: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Issue summary",
              },
              issue_type: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Issue type",
              },
            },
            required: ["project_key", "summary", "issue_type"],
          },
        },
        {
          name: "jira_update_issue",
          description: "Update a Jira issue",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              issue_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Issue key",
              },
              summary: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "New summary",
              },
            },
            required: ["issue_key"],
          },
        },
        {
          name: "jira_transition_issue",
          description: "Transition a Jira issue to a new status",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              issue_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Issue key",
              },
              transition_name: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Target status",
              },
            },
            required: ["issue_key", "transition_name"],
          },
        },
        {
          name: "jira_get_issue",
          description: "Get a Jira issue by key",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              issue_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Issue key",
              },
            },
            required: ["issue_key"],
          },
        },
        {
          name: "jira_create_sprint",
          description: "Create a Jira sprint",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              board_id: {
                type: agentcore.SchemaDefinitionType.INTEGER,
                description: "Board ID",
              },
              name: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Sprint name",
              },
            },
            required: ["board_id", "name"],
          },
        },
        {
          name: "jira_get_board",
          description: "Get a Jira board for a project",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              project_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Project key",
              },
            },
            required: ["project_key"],
          },
        },
        {
          name: "jira_list_backlog_issues",
          description: "List issues in the backlog for a Jira board",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              board_id: {
                type: agentcore.SchemaDefinitionType.INTEGER,
                description: "Board ID",
              },
              project_key: {
                type: agentcore.SchemaDefinitionType.STRING,
                description: "Optional project key filter",
              },
            },
            required: ["board_id"],
          },
        },
        {
          name: "jira_move_to_sprint",
          description: "Move issues to a sprint",
          inputSchema: {
            type: agentcore.SchemaDefinitionType.OBJECT,
            properties: {
              sprint_id: {
                type: agentcore.SchemaDefinitionType.INTEGER,
                description: "Sprint ID",
              },
              issue_keys: {
                type: agentcore.SchemaDefinitionType.ARRAY,
                description: "List of issue keys",
              },
            },
            required: ["sprint_id", "issue_keys"],
          },
        },
      ]);

      this.gateway.addLambdaTarget("AtlassianProxyTarget", {
        gatewayTargetName: "atlassian",
        description: "Atlassian MCP proxy Lambda (Confluence + Jira)",
        lambdaFunction: atlassianProxyFn,
        toolSchema: atlassianToolSchema,
        credentialProviderConfigurations: [
          agentcore.GatewayCredentialProvider.fromIamRole(),
        ],
      });

      new ssm.StringParameter(this, "SsmAtlassianTargetName", {
        parameterName: `${config.parameterStorePrefix}integrations/atlassian/target-name`,
        stringValue: "atlassian",
        description: "Atlassian Gateway target name",
      });
    }

    // -------------------------------------------------------
    // Integration Config API Lambda + API Gateway
    // -------------------------------------------------------
    const integrationConfigFn = new lambda_.Function(
      this,
      "IntegrationConfigApiLambda",
      {
        functionName: `${config.projectName}-integration-config-api`,
        runtime: lambda_.Runtime.PYTHON_3_12,
        handler: "integration_config_api.handler",
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        code: lambda_.Code.fromAsset(
          path.join(__dirname, "..", "custom-resources"),
          { bundling: undefined },
        ),
        environment: {
          PROJECT_BUCKET: this.projectBucket.bucketName,
        },
      },
    );

    integrationConfigFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject", "s3:ListBucket"],
        resources: [
          `${this.projectBucket.bucketArn}/*`,
          this.projectBucket.bucketArn,
        ],
      }),
    );

    integrationConfigFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "secretsmanager:CreateSecret",
          "secretsmanager:UpdateSecret",
          "secretsmanager:PutSecretValue",
          "secretsmanager:DescribeSecret",
          "secretsmanager:GetSecretValue",
        ],
        resources: [
          `arn:aws:secretsmanager:${region}:${account}:secret:aidlc/projects/*`,
        ],
      }),
    );

    const integrationConfigApi = new apigw.RestApi(
      this,
      "IntegrationConfigApi",
      {
        restApiName: `${config.projectName}-integration-config-api`,
        defaultCorsPreflightOptions: {
          allowOrigins: apigw.Cors.ALL_ORIGINS,
          allowMethods: apigw.Cors.ALL_METHODS,
        },
      },
    );

    const cognitoAuthorizer = new apigw.CognitoUserPoolsAuthorizer(
      this,
      "IntegrationConfigAuthorizer",
      { cognitoUserPools: [props.auth.userPool] },
    );

    const lambdaIntegration = new apigw.LambdaIntegration(integrationConfigFn);
    const authOptions: apigw.MethodOptions = {
      authorizer: cognitoAuthorizer,
      authorizationType: apigw.AuthorizationType.COGNITO,
    };

    const projectsResource = integrationConfigApi.root.addResource("projects");
    const projectIdResource = projectsResource.addResource("{projectId}");
    const integrationsResource = projectIdResource.addResource("integrations");
    integrationsResource.addMethod("GET", lambdaIntegration, authOptions);

    const integrationIdResource =
      integrationsResource.addResource("{integrationId}");
    integrationIdResource.addMethod("PUT", lambdaIntegration, authOptions);

    const statusResource = integrationIdResource.addResource("status");
    statusResource.addMethod("GET", lambdaIntegration, authOptions);

    this.integrationConfigApiUrl = integrationConfigApi.url;

    // -------------------------------------------------------
    // SSM Parameter Store (centralized configuration)
    // -------------------------------------------------------
    const prefix = config.parameterStorePrefix;

    const ssmBedrockModelId = new ssm.StringParameter(
      this,
      "SsmBedrockModelId",
      {
        parameterName: `${prefix}bedrock/model-id`,
        stringValue: config.runtime.bedrockModelId,
        description: "Bedrock foundation model ID",
      },
    );

    const ssmMemoryId = new ssm.StringParameter(this, "SsmMemoryId", {
      parameterName: `${prefix}memory/id`,
      stringValue: this.memory.memoryId,
      description: "AgentCore Memory resource ID",
    });

    const ssmGatewayEndpoint = new ssm.StringParameter(
      this,
      "SsmGatewayEndpoint",
      {
        parameterName: `${prefix}gateway/endpoint`,
        stringValue: this.gateway.gatewayUrl!,
        description: "AgentCore Gateway MCP endpoint URL",
      },
    );

    const ssmGatewayScope = new ssm.StringParameter(this, "SsmGatewayScope", {
      parameterName: `${prefix}gateway/scope`,
      stringValue: "agentcore/gateway",
      description: "OAuth scope for Gateway access",
    });

    this.ssmParameters = [
      ssmBedrockModelId,
      ssmMemoryId,
      ssmGatewayEndpoint,
      ssmGatewayScope,
    ];

    // -------------------------------------------------------
    // AgentCore Runtime (containerized Strands agent)
    // -------------------------------------------------------
    const networkConfiguration =
      agentcore.RuntimeNetworkConfiguration.usingPublicNetwork();

    this.runtime = new agentcore.Runtime(this, "Runtime", {
      runtimeName: config.runtime.name,
      description: config.runtime.description,
      agentRuntimeArtifact: agentcore.AgentRuntimeArtifact.fromImageUri(
        `${props.build.agentEcrRepo.repositoryUri}:${props.build.imageTag}`,
      ),
      authorizerConfiguration:
        agentcore.RuntimeAuthorizerConfiguration.usingCognito(
          props.auth.userPool,
          [props.auth.userPoolClient, props.auth.pkceClient],
        ),
      networkConfiguration,
      environmentVariables: {
        GATEWAY_MCP_URL: this.gateway.gatewayUrl!,
        GATEWAY_CLIENT_ID: props.auth.userPoolClient.userPoolClientId,
        GATEWAY_CLIENT_SECRET_ARN: props.auth.clientSecret.secretArn,
        GATEWAY_TOKEN_ENDPOINT: props.auth.cognitoTokenEndpoint,
        GATEWAY_SCOPE: "agentcore/gateway",
        AGENTCORE_MEMORY_ID: this.memory.memoryId,
        BEDROCK_MODEL_ID: config.runtime.bedrockModelId,
        SYSTEM_PROMPT_BUCKET: props.assetsBucket.bucket.bucketName,
        SYSTEM_PROMPT_PREFIX: this.systemPromptPrefix,
        AWS_REGION: region,
        PROJECT_BUCKET: this.projectBucket.bucketName,
      },
    });

    // Grant ECR pull permissions to the runtime's execution role
    props.build.agentEcrRepo.grantPull(this.runtime);

    // Ensure the agent Docker image is built before the Runtime is created
    this.runtime.node.addDependency(props.build.agentBuildCustomResource);

    // Also grant ECR authorization token permission
    this.runtime.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecr:GetAuthorizationToken"],
        resources: ["*"],
      }),
    );

    // Grant permissions to the Runtime
    // Bedrock model invoke
    const modelId = config.runtime.bedrockModelId;
    const isInferenceProfile =
      modelId.startsWith("us.") ||
      modelId.startsWith("eu.") ||
      modelId.startsWith("ap.") ||
      modelId.startsWith("global.");
    const bedrockModelArn = isInferenceProfile
      ? `arn:aws:bedrock:${region}:${account}:inference-profile/${modelId}`
      : `arn:aws:bedrock:${region}::foundation-model/${modelId}`;
    const bedrockResources = isInferenceProfile
      ? [
          bedrockModelArn,
          // Cross-region inference profiles also need access to the underlying foundation model
          `arn:aws:bedrock:*::foundation-model/${modelId.replace(/^(us|eu|ap|global)\./, "")}`,
        ]
      : [bedrockModelArn];

    this.runtime.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: bedrockResources,
      }),
    );

    // Secrets Manager read (Cognito client secret)
    props.auth.clientSecret.grantRead(this.runtime);

    // S3 read for system prompts
    this.projectBucket.grantRead(this.runtime, `${this.systemPromptPrefix}/*`);

    // S3 read/write for session persistence (graph-level S3SessionManager)
    this.projectBucket.grantReadWrite(this.runtime, `*/sessions/*`);

    // Memory access
    this.memory.grantFullAccess(this.runtime);

    // SSM read for all parameters
    this.runtime.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath",
        ],
        resources: [`arn:aws:ssm:${region}:${account}:parameter${prefix}*`],
      }),
    );

    // -------------------------------------------------------
    // Runtime ARN SSM Parameter
    // -------------------------------------------------------
    const ssmRuntimeArn = new ssm.StringParameter(this, "SsmRuntimeArn", {
      parameterName: `${prefix}runtime/arn`,
      stringValue: this.runtime.agentRuntimeArn,
      description: "AgentCore Runtime ARN",
    });

    this.ssmParameters.push(ssmRuntimeArn);

    // -------------------------------------------------------
    // Observability: Transaction Search + Log Delivery
    // -------------------------------------------------------

    /**
     * Configure AgentCore observability:
     * 1. Enable CloudWatch Transaction Search (account-level, one-time)
     * 2. Create log groups and log delivery for Runtime (APPLICATION_LOGS + USAGE_LOGS)
     * 3. Create log groups and log delivery for Gateway (APPLICATION_LOGS)
     * 4. Create log groups and log delivery for Memory (APPLICATION_LOGS)
     *
     * Log delivery uses the CloudWatch Logs vended-logs API:
     *   PutDeliverySource → PutDeliveryDestination → CreateDelivery
     */

    // -------------------------------------------------------
    // 1. Enable Transaction Search (idempotent Lambda)
    //
    // The X-Ray updateTraceSegmentDestination API errors when
    // the destination is already set. This Lambda checks the
    // current state first and only mutates when needed, making
    // it safe for both first deploy and subsequent updates.
    // -------------------------------------------------------
    const txnSearchFn = new lambda_.Function(this, "TxnSearchFn", {
      functionName: `${config.projectName}-txn-search-setup`,
      runtime: lambda_.Runtime.PYTHON_3_12,
      handler: "index.handler",
      timeout: cdk.Duration.seconds(60),
      code: lambda_.Code.fromInline(
        fs.readFileSync(
          path.join(__dirname, "..", "custom-resources", "txn_search_setup.py"),
          "utf-8",
        ),
      ),
    });

    txnSearchFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "xray:UpdateTraceSegmentDestination",
          "xray:GetTraceSegmentDestination",
          "xray:UpdateIndexingRule",
          "xray:GetIndexingRules",
          "logs:PutResourcePolicy",
          "logs:DeleteResourcePolicy",
          "logs:DescribeResourcePolicies",
          "application-signals:StartDiscovery",
        ],
        resources: ["*"],
      }),
    );
    txnSearchFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutRetentionPolicy",
        ],
        resources: [
          `arn:aws:logs:${region}:${account}:log-group:aws/spans:*`,
          `arn:aws:logs:${region}:${account}:log-group:/aws/application-signals/data:*`,
        ],
      }),
    );

    const txnSearchProvider = new cr.Provider(this, "TxnSearchProvider", {
      onEventHandler: txnSearchFn,
    });

    new cdk.CustomResource(this, "TxnSearchSetup", {
      serviceToken: txnSearchProvider.serviceToken,
      properties: {
        Region: region,
        AccountId: account,
        SamplingPercentage: config.observability.samplingPercentage,
      },
    });

    // -------------------------------------------------------
    // 2. Runtime Log Delivery (APPLICATION_LOGS + USAGE_LOGS)
    // -------------------------------------------------------
    const runtimeLogGroupApp = new logs.LogGroup(this, "RuntimeAppLogGroup", {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/${config.runtime.name}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const runtimeLogGroupUsage = new logs.LogGroup(
      this,
      "RuntimeUsageLogGroup",
      {
        logGroupName: `/aws/vendedlogs/bedrock-agentcore/runtime/USAGE_LOGS/${config.runtime.name}`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    );

    this.createLogDelivery("RuntimeApp", {
      resourceArn: this.runtime.agentRuntimeArn,
      logType: "APPLICATION_LOGS",
      logGroup: runtimeLogGroupApp,
    });

    this.createLogDelivery("RuntimeUsage", {
      resourceArn: this.runtime.agentRuntimeArn,
      logType: "USAGE_LOGS",
      logGroup: runtimeLogGroupUsage,
    });

    // -------------------------------------------------------
    // 3. Gateway Log Delivery (APPLICATION_LOGS)
    // -------------------------------------------------------
    const gatewayLogGroup = new logs.LogGroup(this, "GatewayAppLogGroup", {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/${config.gateway.name}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.createLogDelivery("GatewayApp", {
      resourceArn: this.gateway.gatewayArn,
      logType: "APPLICATION_LOGS",
      logGroup: gatewayLogGroup,
    });

    // -------------------------------------------------------
    // 4. Memory Log Delivery (APPLICATION_LOGS)
    // -------------------------------------------------------
    const memoryLogGroup = new logs.LogGroup(this, "MemoryAppLogGroup", {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/memory/APPLICATION_LOGS/${config.memory.name}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.createLogDelivery("MemoryApp", {
      resourceArn: this.memory.memoryArn,
      logType: "APPLICATION_LOGS",
      logGroup: memoryLogGroup,
    });

    // -------------------------------------------------------
    // 5. Bedrock Model Invocation Logging (CloudWatch + S3)
    //
    // PutModelInvocationLoggingConfiguration is idempotent (PUT).
    // The log group and S3 bucket may already exist from a prior
    // deploy, so the Lambda creates them only if missing.
    // -------------------------------------------------------
    const bedrockLogGroupName = "bedrock_model_invocation_loggrp";
    const bedrockS3BucketName = `bedrock-invoc-log-overflow-${account}-${region}`;
    const bedrockLogGroupArn = `arn:aws:logs:${region}:${account}:log-group:${bedrockLogGroupName}`;

    // S3 bucket for large data overflow (RETAIN so it survives stack deletion)
    const bedrockLogBucket = new s3.Bucket(this, "BedrockInvocationLogBucket", {
      bucketName: bedrockS3BucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // S3 bucket policy allowing Bedrock to write logs
    bedrockLogBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "AmazonBedrockLogsWrite",
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal("bedrock.amazonaws.com")],
        actions: ["s3:PutObject"],
        resources: [
          `${bedrockLogBucket.bucketArn}/AWSLogs/${account}/BedrockModelInvocationLogs/*`,
        ],
        conditions: {
          StringEquals: { "aws:SourceAccount": account },
          ArnLike: {
            "aws:SourceArn": `arn:aws:bedrock:${region}:${account}:*`,
          },
        },
      }),
    );

    // IAM role for Bedrock to write to CloudWatch Logs
    const bedrockLoggingRole = new iam.Role(
      this,
      "BedrockInvocationLoggingRole",
      {
        assumedBy: new iam.ServicePrincipal("bedrock.amazonaws.com", {
          conditions: {
            StringEquals: { "aws:SourceAccount": account },
            ArnLike: {
              "aws:SourceArn": `arn:aws:bedrock:${region}:${account}:*`,
            },
          },
        }),
        inlinePolicies: {
          BedrockLogging: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
                resources: [
                  `${bedrockLogGroupArn}:log-stream:aws/bedrock/modelinvocations`,
                ],
              }),
            ],
          }),
        },
      },
    );

    const bedrockLoggingFn = new lambda_.Function(this, "BedrockLoggingFn", {
      functionName: `${config.projectName}-bedrock-logging-setup`,
      runtime: lambda_.Runtime.PYTHON_3_12,
      handler: "index.handler",
      timeout: cdk.Duration.seconds(60),
      code: lambda_.Code.fromInline(
        fs.readFileSync(
          path.join(
            __dirname,
            "..",
            "custom-resources",
            "bedrock_logging_setup.py",
          ),
          "utf-8",
        ),
      ),
    });

    bedrockLoggingFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:PutModelInvocationLoggingConfiguration",
          "bedrock:GetModelInvocationLoggingConfiguration",
        ],
        resources: ["*"],
      }),
    );
    bedrockLoggingFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["logs:CreateLogGroup", "logs:PutRetentionPolicy"],
        resources: [bedrockLogGroupArn, `${bedrockLogGroupArn}:*`],
      }),
    );
    bedrockLoggingFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iam:PassRole"],
        resources: [bedrockLoggingRole.roleArn],
        conditions: {
          StringEquals: { "iam:PassedToService": "bedrock.amazonaws.com" },
        },
      }),
    );

    const bedrockLoggingProvider = new cr.Provider(
      this,
      "BedrockLoggingProvider",
      {
        onEventHandler: bedrockLoggingFn,
      },
    );

    const bedrockLoggingCr = new cdk.CustomResource(
      this,
      "BedrockLoggingSetup",
      {
        serviceToken: bedrockLoggingProvider.serviceToken,
        properties: {
          Region: region,
          LogGroupName: bedrockLogGroupName,
          S3BucketName: bedrockS3BucketName,
          RoleArn: bedrockLoggingRole.roleArn,
          RetentionDays: 30,
        },
      },
    );

    bedrockLoggingCr.node.addDependency(bedrockLogBucket);
    bedrockLoggingCr.node.addDependency(bedrockLoggingRole);
  }

  /**
   * Create a vended-log delivery pipeline using a Lambda-backed
   * custom resource that handles the full lifecycle idempotently:
   *   PutDeliverySource → PutDeliveryDestination → CreateDelivery
   *
   * On delete: DeleteDelivery → DeleteDeliveryDestination → DeleteDeliverySource
   *
   * The Lambda checks existing state before mutating, so repeated
   * deploys are safe.
   */
  private createLogDelivery(
    id: string,
    opts: {
      resourceArn: string;
      logType: string;
      logGroup: logs.ILogGroup;
    },
  ): void {
    const account = cdk.Stack.of(this).account;
    const region = cdk.Stack.of(this).region;

    const sourceName = `${id}-source`;
    const destName = `${id}-dest`;

    const fn = new lambda_.Function(this, `${id}Fn`, {
      functionName: `${cdk.Names.uniqueResourceName(this, { maxLength: 40, separator: "-" }).toLowerCase()}-${id.toLowerCase()}`,
      runtime: lambda_.Runtime.PYTHON_3_12,
      handler: "index.handler",
      timeout: cdk.Duration.seconds(120),
      code: lambda_.Code.fromInline(
        fs.readFileSync(
          path.join(__dirname, "..", "custom-resources", "log_delivery.py"),
          "utf-8",
        ),
      ),
    });

    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "logs:PutDeliverySource",
          "logs:DeleteDeliverySource",
          "logs:PutDeliveryDestination",
          "logs:DeleteDeliveryDestination",
          "logs:CreateDelivery",
          "logs:DeleteDelivery",
          "logs:GetDelivery",
          "logs:DescribeDeliveries",
          "logs:DescribeDeliverySources",
          "logs:DescribeDeliveryDestinations",
        ],
        resources: ["*"],
      }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["bedrock-agentcore:AllowVendedLogDeliveryForResource"],
        resources: ["*"],
      }),
    );

    // V2 vended log delivery requires the caller to have resource policy
    // permissions on the destination log group so AWS can auto-create the
    // policy allowing delivery.logs.amazonaws.com to write log streams.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "logs:PutResourcePolicy",
          "logs:DescribeResourcePolicies",
          "logs:DescribeLogGroups",
        ],
        resources: [`arn:aws:logs:${region}:${account}:*`],
      }),
    );

    const provider = new cr.Provider(this, `${id}Provider`, {
      onEventHandler: fn,
    });

    new cdk.CustomResource(this, `${id}CR`, {
      serviceToken: provider.serviceToken,
      properties: {
        SourceName: sourceName,
        DestName: destName,
        LogType: opts.logType,
        ResourceArn: opts.resourceArn,
        LogGroupArn: opts.logGroup.logGroupArn,
        Region: cdk.Stack.of(this).region,
      },
    });
  }
}
