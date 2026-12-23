# Azure OpenAI Example

This example demonstrates how to use Azure OpenAI with Inngest's Step AI functionality.

## Setup

1. Create a `.env` file in this directory with your Azure OpenAI credentials:

```env
AZURE_OPENAI_ENDPOINT=https://your-resource.openai.azure.com/
AZURE_OPENAI_DEPLOYMENT=your-deployment-name
AZURE_OPENAI_API_KEY=your-api-key-here
```

2. Install dependencies:

```bash
npm install
```

3. Start the server:

```bash
npm run dev
```

## Testing

With the app running, start the Inngest Dev Server in another terminal and point it to the app's function endpoint:

```bash
npx inngest-cli@latest dev -u http://localhost:3000/api/inngest
```

Send the trigger event from the Dev Server UI at http://localhost:8288, or POST it to the Dev Server's event endpoint. The `key` path segment is a placeholder for local development.

```bash
curl -X POST http://localhost:8288/e/key \
  -H "Content-Type: application/json" \
  -d '{
    "name": "azure-test-function/event",
    "data": {}
  }'
```

## Azure OpenAI Requirements

- An Azure OpenAI resource
- A deployed model on Azure AI Foundry
- The appropriate API key, deployment name (model name) and endpoint URL
