# Tally MCP server

[![Tests](https://github.com/jorgeboabaid/tally-mcp-server/actions/workflows/test.yml/badge.svg)](https://github.com/jorgeboabaid/tally-mcp-server/actions/workflows/test.yml)

A small server that lets an AI assistant read and create forms in [Tally](https://tally.so) through Tally's official API. It uses the Model Context Protocol (MCP), so it works with assistants that can run a local MCP server.

I built it because I make forms for my company and got tired of clicking through the editor for each question.

## What it can do

- List workspaces, forms and answers.
- Create a form from a plain list of questions.
- Update a form, publish it or move it to the trash.

New forms stay as drafts unless the request says to publish. That limit is in the default value and in the instructions the assistant reads. It is not a lock: an assistant that asks to publish will publish.

## Set it up

You need Node 20 or later and an API key from your Tally settings.

```bash
npm install
```

Then add it to your assistant's MCP configuration:

```json
{
  "mcpServers": {
    "tally": {
      "command": "node",
      "args": ["/path/to/tally-mcp-server/index.js"],
      "env": { "TALLY_API_KEY": "your key" }
    }
  }
}
```

The key gives access to every form and answer in the account. Keep it out of the repository.

## Tests

```bash
npm test
```

They check how questions turn into Tally blocks, without calling the API.

The messages and comments are in Portuguese. This is not an official Tally project. I built it with AI coding assistants.
