# Architecture

chartbeat is a single-user, serverless AWS app in `us-east-1`, defined in [`template.yaml`](../template.yaml). Senders push pictures, SVG drawings, Markdown or HTML; screens around the house show them as soon as they arrive.

## How a push reaches a screen

```mermaid
flowchart LR
  subgraph Senders
    CLI["chartbeat command<br/>(chartbeat-cli)"]
    Claude["Claude<br/>(remote MCP client)"]
    Other["Anything that can<br/>make an HTTPS call"]
  end

  subgraph Screens["Screens (TV, Raspberry Pi, spare monitor)"]
    Page["Screen page in a browser<br/>(web/)"]
  end

  subgraph Edge["Edge, under the project domain"]
    CF["CloudFront<br/>screen.&lt;domain&gt;"]
    HTTP["HTTP API<br/>api.&lt;domain&gt;/v1"]
    MCPAPI["HTTP API<br/>mcp.&lt;domain&gt;/mcp"]
    WSAPI["WebSocket API<br/>ws.&lt;domain&gt;"]
  end

  subgraph Functions["Lambda functions"]
    Auth["chartbeat-authorizer<br/>sender keys / screen tokens"]
    Api["chartbeat-api<br/>pushes, screens, rooms,<br/>pairing, dashboard"]
    Mcp["chartbeat-mcp<br/>MCP tools, checks<br/>its own bearer key"]
    Render["chartbeat-render<br/>Markdown/HTML/SVG to PNG<br/>(Satori + resvg)"]
    Ws["chartbeat-ws<br/>connect, disconnect, ping"]
  end

  subgraph Storage
    Table[("DynamoDB<br/>chartbeat-main")]
    Images[("S3<br/>images bucket")]
    WebB[("S3<br/>web bucket")]
    Keys[("SSM Parameter Store<br/>sender key hashes")]
  end

  CLI -- "Bearer key" --> HTTP
  Other -- "Bearer key" --> HTTP
  Claude -- "Bearer key" --> MCPAPI

  HTTP --> Auth
  Auth --> Keys
  Auth --> Table
  HTTP --> Api
  MCPAPI --> Mcp
  Mcp --> Keys

  Api --> Render
  Mcp --> Render
  Api --> Table
  Mcp --> Table
  Api --> Images
  Mcp --> Images

  Api -- "post to connection" --> WSAPI
  Mcp -- "post to connection" --> WSAPI
  WSAPI -- "push message" --> Page

  Page -- "load page" --> CF
  CF --> WebB
  Page -- "pair, ticket,<br/>current state" --> HTTP
  Page -- "open socket<br/>with ticket" --> WSAPI
  WSAPI --> Ws
  Ws --> Table
  Page -- "short-lived<br/>presigned URL" --> Images
```

### The flow in words

1. **A screen starts up.** It loads the static page from CloudFront (backed by the private web bucket). If it has no token yet it calls `POST /v1/pair/start` and `/v1/pair/poll`, the only routes with no credential, and shows a pairing code.
2. **Pairing.** The owner (or an agent such as Claude) approves it in one step, `pair approve CODE NUMBER`, with either sender key. An alert goes out on every pairing. A new screen goes in the room `main` unless another room is named.
3. **The screen connects.** With its screen token it asks `POST /v1/screen/ws-ticket` for a ticket that lasts 60 seconds, then opens the WebSocket with that ticket. `chartbeat-ws` records the connection in DynamoDB.
4. **A sender pushes.** The `chartbeat` command (or any HTTPS client) calls the HTTP API with a bearer key, checked by `chartbeat-authorizer` against hashes in Parameter Store. Claude uses the MCP server instead, which checks the same keys itself.
5. **Rendering.** Markdown, HTML and SVG go to `chartbeat-render`, which returns a PNG. Pictures are stored in the images bucket.
6. **Delivery.** The API or MCP function posts a message to each target screen's WebSocket connection. The screen fetches the picture from a presigned S3 URL that expires after 15 minutes.

## Guardrails and alerts

```mermaid
flowchart LR
  subgraph Watch["What is watched"]
    Alarms["CloudWatch alarms<br/>throttles, errors, request counts,<br/>4xx, socket connects, screen requests"]
    Changes["EventBridge rules on CloudTrail<br/>code, IAM, policy, key and tag changes"]
    Pairing["Every screen pairing<br/>(from chartbeat-api)"]
    Budget["AWS Budget<br/>chartbeat-monthly, tagged project=chartbeat"]
    Anomaly["Cost anomaly alerts"]
  end

  Topic["SNS topic<br/>chartbeat-alerts"]
  Email["Email to the owner"]
  Stop["Budget action:<br/>attach chartbeat-spend-stop<br/>(deny everything but logs)<br/>to the app roles and the<br/>deploy execution role"]

  Alarms --> Topic
  Changes --> Topic
  Pairing --> Topic
  Topic --> Email
  Budget -- "50%, 80%, 100%" --> Email
  Budget -- "150%" --> Stop
  Anomaly --> Email
```

- Every app role lives under `/chartbeat-app/` with the `chartbeat-boundary` permissions boundary, and every function has a small reserved concurrency.
- Deploys run through a separate CloudFormation execution role. See the setup walkthrough in the [install guide](install.md#setup-walkthrough) for the order things are created in.
