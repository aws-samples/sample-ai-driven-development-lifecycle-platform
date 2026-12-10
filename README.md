# AIDLC Platform

A sample of an AI Driven Development Lifecycle (AI-DLC) platform built on AWS. It takes a user's project idea and autonomously guides it through the full SDLC — from requirements gathering and architecture design through code generation and testing — using a multi-agent system built on AWS Bedrock AgentCore and the Strands Agent SDK.

Users interact via a React web UI. They describe a project, answer clarifying questions (Human-in-the-Loop), and the system produces structured artifacts: requirements docs, architecture designs, user stories, code, and test results — all stored in S3 and optionally synced to Atlassian Confluence/Jira.

---

## Why is this relevant?

This sample project showcases the capabilities of the [AI Driven Development Lifecycle (AI-DLC)](https://aws.amazon.com/blogs/devops/ai-driven-development-life-cycle/) methodology and how it can be integrated into a platform. It demonstrates how to leverage Agentic AI to revolutionize both software architecture design and development — generating standardized patterns, optimizing configurations, ensuring compliance, and creating documentation.

AI-DLC is an AI-centric transformative approach to software development that emphasizes two powerful dimensions:

- **AI-Powered Execution with Human Oversight**: AI systematically creates detailed work plans, actively seeks clarification and guidance, and defers critical decisions to humans. This is critical since only humans possess the contextual understanding and knowledge of business requirements needed to make informed choices.
- **Dynamic Team Collaboration**: As AI handles routine tasks, teams unite in collaborative spaces for real-time problem-solving, creative thinking, and rapid decision-making. This shift from isolated work to high-energy teamwork accelerates innovation and delivery.

<p align="center">
  <img src="docs/images/aidlc-overview.png" alt="AI Driven Development Lifecycle" width="600" />
</p>

> 💡 For a deep dive on the concepts, see the [AI Driven Development Lifecycle blog post](https://aws.amazon.com/blogs/devops/ai-driven-development-life-cycle/).

**Who is this for?** Product owners, project managers, architects, and engineering leaders who want to reduce the operational burden of a standard development lifecycle and explore how Agentic AI can accelerate cloud-native software delivery.

---

## Architecture

The AI-DLC Platform follows a layered architecture that separates concerns and enables scalability. User interactions flow from the Portal (or an external IDE like Kiro) through an orchestration layer to specialized AI agents, which leverage **MCP (Model Context Protocol)** tools to perform specific tasks. All artifacts live in Amazon S3 as the central repository for project state and generated work products.

<p align="center">
  <img src="docs/images/architecture.png" alt="AI-DLC Platform Architecture" width="900" />
</p>

Key components:

- **Orchestrator**: 14-node Strands GraphBuilder graph covering inception and construction stages
- **Agents**: Stage-specific specialist agents (requirements, design, code generation, build & test, etc.)
- **Gateway**: AWS Bedrock AgentCore Gateway with MCP protocol — wraps Lambda tools for file ops and integrations
- **Memory**: AWS Bedrock AgentCore Memory (summarization + semantic)
- **Frontend**: React 18 + Vite + TypeScript, deployed to S3 + CloudFront
- **Auth**: Amazon Cognito (PKCE for UI, client credentials for agent ↔ Gateway)

See [`code/docs/ARCHITECTURE.md`](code/docs/ARCHITECTURE.md) for full architecture details.

---

## Installation

### Prerequisites

- AWS account with administrator access
- AWS CLI configured (`aws configure`)
- Node.js 20+
- [Yarn](https://classic.yarnpkg.com/lang/en/docs/install/) (`npm install -g yarn`)
- Docker running locally (for building the ARM64 agent container)
- AWS CDK v2 (`npm install -g aws-cdk`)

### Steps

1. **Clone the repo**

   ```bash
   git clone <repo-url>
   cd AIDLC-Platform-Solution
   ```

2. **Install dependencies**

   ```bash
   yarn install
   ```

3. **Bootstrap CDK in your AWS account** (first time only)

   ```bash
   cd cdk
   cdk bootstrap
   cd ..
   ```

4. **Deploy the stack**

   ```bash
   yarn deploy-infrastructure
   ```

   This packages all assets (agent container source, UI build, Lambda zips), uploads them to an S3 assets bucket (`aidlc-assets-<account>-<region>`), and deploys the `AIDLCPlatformWorkshop` CloudFormation stack. Full deployment typically takes 15–20 minutes (the CodeBuild job for the ARM64 agent container is the long pole).

   **Optional: link an external IDE.** If you want the UI to display an "Open IDE" button (pointing to VSCode Server, Cloud9, or any URL), pass it via CDK context. Arguments after `yarn deploy-infrastructure` are passed to `cdk deploy`:

   ```bash
   yarn deploy-infrastructure -c ideUrl=https://your-ide.example.com
   ```

   Omit `-c ideUrl=...` to hide the button.

   Always deploy through `yarn deploy-infrastructure` rather than calling `cdk deploy` directly. The packaging step checks that your account owns the assets bucket before uploading to it.

5. **Grab the outputs**

   When deployment completes, the stack prints:

   | Output                               | What it is                        |
   | ------------------------------------ | --------------------------------- |
   | `AIDLCPlatformURL`                   | CloudFront URL for the web UI     |
   | `TestUserEmail` / `TestUserPassword` | Pre-provisioned Cognito test user |

### Tear down

```bash
yarn delete-infrastructure
```

> The assets bucket (`aidlc-assets-<account>-<region>`) is created outside the stack, so `cdk destroy` will not remove it. If you no longer need the packaged zips, delete it manually, but only after the `AIDLCPlatformWorkshop` stack has been deleted. The running stack still reads from this bucket.

---

## Getting Started

Once the stack is deployed, open the AI-DLC Platform and create your first project.

### Log in to the AI-DLC Platform

Open the `AIDLCPlatformURL` output in your browser — this is the CloudFront-hosted portal.

<p align="center">
  <img src="docs/images/portal-homepage.png" alt="AI-DLC Platform landing page" width="600" />
</p>

Click **Sign In** and enter the `TestUserEmail` and `TestUserPassword` values from the stack outputs.

<p align="center">
  <img src="docs/images/portal-login.png" alt="Login page" width="600" />
</p>

After logging in, click **Create Project**, enter a name and description, and follow the on-screen prompts. The agents will walk you through requirements gathering, user stories, architecture design, and code generation — pausing at each stage to let you review and approve artifacts before moving on.

### From Inception to Construction

Once the Inception phase is complete, the platform will have generated a full set of design artifacts — requirements, user stories, workflow plans, and application architecture — all stored in S3 and visible in the portal's document viewer.

<p align="center">
  <img src="docs/images/inception-completed.png" alt="Inception phase completed with generated artifacts" width="700" />
</p>

Take these artifacts to your preferred IDE — [Kiro](https://kiro.dev), Claude Code, or any AI-assisted development environment — and start the Construction phase. The design documents provide the structured context that coding agents need to generate implementation code, infrastructure templates, and tests aligned with the decisions made during Inception.

### Want to dive deeper?

For a guided, step-by-step walkthrough — including recommended prompts, expected Kiro CLI responses, and deeper context on each AI-DLC phase — check out the full workshop:

> **[AI-DLC Platform Workshop →](https://catalog.us-east-1.prod.workshops.aws/workshops/99049ad5-14fa-4810-85ec-ac23173c9082/en-US)**

---

## Contributing

Contributions are welcome. Please open an issue to discuss substantial changes before submitting a pull request.

## License

See [LICENSE](LICENSE) for details.
