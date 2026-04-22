import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as cognitoIdentity from "aws-cdk-lib/aws-cognito-identitypool";
import * as cr from "aws-cdk-lib/custom-resources";
import * as lambda_ from "aws-cdk-lib/aws-lambda";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { DeploymentConfig } from "./config";

export interface Params {
  readonly config: DeploymentConfig;
}

export class AIDLCPlatformAuth extends Construct {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly resourceServer: cognito.UserPoolResourceServer;
  public readonly pkceClient: cognito.UserPoolClient;
  public readonly clientSecret: secretsmanager.Secret;
  public readonly identityPool: cognitoIdentity.IdentityPool;
  public readonly cognitoTokenEndpoint: string;
  public readonly domainPrefix: string;
  public readonly testUserEmail: string;
  public readonly testUserPassword: string;

  constructor(scope: Construct, id: string, props: Params) {
    super(scope, id);

    const { config } = props;
    const account = cdk.Stack.of(this).account;
    const region = cdk.Stack.of(this).region;

    // -------------------------------------------------------
    // Cognito User Pool (OAuth 2.0 identity)
    // -------------------------------------------------------

    // Auto-confirm Lambda: skips email verification for dev/demo
    const autoConfirmFn = new lambda_.Function(this, "AutoConfirmFn", {
      functionName: `${config.projectName}-auto-confirm`,
      runtime: lambda_.Runtime.NODEJS_20_X,
      handler: "index.handler",
      code: lambda_.Code.fromInline(`
        exports.handler = async (event) => {
          event.response.autoConfirmUser = true;
          if (event.request.userAttributes.email) {
            event.response.autoVerifyEmail = true;
          }
          return event;
        };
      `),
    });

    this.userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: config.cognito.userPoolName,
      signInCaseSensitive: false,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      lambdaTriggers: {
        preSignUp: autoConfirmFn,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Resource server with a scope for Gateway OAuth
    this.resourceServer = this.userPool.addResourceServer("ResourceServer", {
      identifier: "agentcore",
      scopes: [
        {
          scopeName: "gateway",
          scopeDescription: "Access to AgentCore Gateway tools",
        },
      ],
    });

    // OAuth scopes for the app client
    const oauthScopes = [
      cognito.OAuthScope.resourceServer(this.resourceServer, {
        scopeName: "gateway",
        scopeDescription: "Access to AgentCore Gateway tools",
      }),
    ];

    // App client with client credentials flow (machine-to-machine)
    this.userPoolClient = this.userPool.addClient("AppClient", {
      userPoolClientName: config.cognito.appClientName,
      generateSecret: true,
      oAuth: {
        flows: {
          clientCredentials: true,
        },
        scopes: oauthScopes,
      },
    });

    // PKCE app client for browser-based auth (no secret, SRP flow)
    // OAuth callback URLs are added later via escape hatch once CloudFront domain is known.
    this.pkceClient = this.userPool.addClient("PkceClient", {
      userPoolClientName: "agentcore-pkce-client",
      generateSecret: false,
      authFlows: {
        userSrp: true,
      },
      accessTokenValidity: cdk.Duration.hours(24),
      idTokenValidity: cdk.Duration.hours(24),
      refreshTokenValidity: cdk.Duration.days(30),
    });

    // -------------------------------------------------------
    // Cognito Identity Pool (for S3 credentials in browser)
    // -------------------------------------------------------
    this.identityPool = new cognitoIdentity.IdentityPool(this, "IdentityPool", {
      identityPoolName: `${config.projectName}-identity-pool`,
      allowUnauthenticatedIdentities: false,
      authenticationProviders: {
        userPools: [
          new cognitoIdentity.UserPoolAuthenticationProvider({
            userPool: this.userPool,
            userPoolClient: this.pkceClient,
          }),
        ],
      },
    });

    // Cognito domain for the OAuth2 token endpoint
    this.domainPrefix = `${cdk.Names.uniqueResourceName(this, {
      maxLength: 50,
      separator: "-",
    }).toLowerCase()}-${cdk.Stack.of(this).account}`;

    const domainPrefix = this.domainPrefix;
    this.userPoolDomain = this.userPool.addDomain("Domain", {
      cognitoDomain: {
        domainPrefix,
      },
    });

    const prefix = config.parameterStorePrefix;

    // Store the Cognito app client secret in Secrets Manager
    this.clientSecret = new secretsmanager.Secret(this, "CognitoClientSecret", {
      secretName: `${prefix}secrets/cognito-client-secret`,
      description: "Cognito app client secret for AgentCore OAuth",
      secretStringValue: this.userPoolClient.userPoolClientSecret,
    });

    // -------------------------------------------------------
    // Cognito Groups (SDLC roles)
    // -------------------------------------------------------
    const cognitoGroups = [
      { name: "requirements-analyst", description: "Requirements Analyst" },
      { name: "system-architect", description: "System Architect" },
      { name: "software-developer", description: "Software Developer" },
      { name: "qa-engineer", description: "QA Engineer" },
      { name: "devops-engineer", description: "DevOps Engineer" },
      { name: "maintenance-specialist", description: "Maintenance Specialist" },
    ];

    for (const group of cognitoGroups) {
      new cognito.CfnUserPoolGroup(this, `Group-${group.name}`, {
        userPoolId: this.userPool.userPoolId,
        groupName: group.name,
        description: group.description,
      });
    }

    // -------------------------------------------------------
    // Test user (software-developer group)
    // -------------------------------------------------------
    const testUserEmail = "testuser@example.com";
    const testUserPassword = `Test-${cdk.Names.uniqueId(this).slice(0, 8)}!Pw3`;

    const createTestUser = new cr.AwsCustomResource(this, "CreateTestUser", {
      onCreate: {
        service: "CognitoIdentityServiceProvider",
        action: "adminCreateUser",
        parameters: {
          UserPoolId: this.userPool.userPoolId,
          Username: testUserEmail,
          TemporaryPassword: testUserPassword,
          MessageAction: "SUPPRESS",
          UserAttributes: [
            { Name: "email", Value: testUserEmail },
            { Name: "email_verified", Value: "true" },
          ],
        },
        physicalResourceId: cr.PhysicalResourceId.of("test-user-create"),
      },
      onDelete: {
        service: "CognitoIdentityServiceProvider",
        action: "adminDeleteUser",
        parameters: {
          UserPoolId: this.userPool.userPoolId,
          Username: testUserEmail,
        },
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: [this.userPool.userPoolArn],
      }),
    });

    const setTestUserPassword = new cr.AwsCustomResource(
      this,
      "SetTestUserPassword",
      {
        onCreate: {
          service: "CognitoIdentityServiceProvider",
          action: "adminSetUserPassword",
          parameters: {
            UserPoolId: this.userPool.userPoolId,
            Username: testUserEmail,
            Password: testUserPassword,
            Permanent: true,
          },
          physicalResourceId: cr.PhysicalResourceId.of("test-user-password"),
        },
        policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
          resources: [this.userPool.userPoolArn],
        }),
      },
    );
    setTestUserPassword.node.addDependency(createTestUser);

    const addTestUserToGroup = new cr.AwsCustomResource(
      this,
      "AddTestUserToGroup",
      {
        onCreate: {
          service: "CognitoIdentityServiceProvider",
          action: "adminAddUserToGroup",
          parameters: {
            UserPoolId: this.userPool.userPoolId,
            Username: testUserEmail,
            GroupName: "software-developer",
          },
          physicalResourceId: cr.PhysicalResourceId.of("test-user-group"),
        },
        onDelete: {
          service: "CognitoIdentityServiceProvider",
          action: "adminRemoveUserFromGroup",
          parameters: {
            UserPoolId: this.userPool.userPoolId,
            Username: testUserEmail,
            GroupName: "software-developer",
          },
        },
        policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
          resources: [this.userPool.userPoolArn],
        }),
      },
    );
    addTestUserToGroup.node.addDependency(createTestUser);

    this.testUserEmail = testUserEmail;
    this.testUserPassword = testUserPassword;

    this.cognitoTokenEndpoint = `https://${domainPrefix}.auth.${region}.amazoncognito.com/oauth2/token`;

    new ssm.StringParameter(this, "SsmCognitoUserPoolId", {
      parameterName: `${prefix}cognito/user-pool-id`,
      stringValue: this.userPool.userPoolId,
      description: "Cognito User Pool ID",
    });

    new ssm.StringParameter(this, "SsmCognitoClientId", {
      parameterName: `${prefix}cognito/client-id`,
      stringValue: this.userPoolClient.userPoolClientId,
      description: "Cognito app client ID",
    });

    new ssm.StringParameter(this, "SsmCognitoTokenEndpoint", {
      parameterName: `${prefix}cognito/token-endpoint`,
      stringValue: this.cognitoTokenEndpoint,
      description: "Cognito OAuth2 token endpoint URL",
    });

    new ssm.StringParameter(this, "SsmPkceClientId", {
      parameterName: `${prefix}cognito/pkce-client-id`,
      stringValue: this.pkceClient.userPoolClientId,
      description: "Cognito PKCE app client ID for browser-based auth",
    });
  }
}
