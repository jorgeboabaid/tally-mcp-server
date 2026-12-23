#!/usr/bin/env node
// Tally MCP server — lê e cria formulários no Tally.so via API REST oficial.
// API base: https://api.tally.so   Auth: Authorization: Bearer <token>
//
// Segurança:
//   - Formulários novos ficam em DRAFT por defeito. Nada fica público
//     ("live", a recolher respostas) sem alguém dizer "publica" (status PUBLISHED).
//   - A chave da API vem só da variável de ambiente TALLY_API_KEY.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";

const API_BASE = "https://api.tally.so"; // fixo: a chave só segue para o Tally
const API_KEY = process.env.TALLY_API_KEY;

if (!API_KEY) {
  console.error("[tally-mcp] Falta a variável de ambiente TALLY_API_KEY.");
  process.exit(1);
}

// --- Pedido genérico à API do Tally ---
async function tally(method, path, { params = {}, body } = {}) {
  const url = new URL(API_BASE + (path.startsWith("/") ? path : "/" + path));
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Tally API ${res.status} ${res.statusText} em ${method} ${url.pathname}: ${text.slice(0, 800)}`
    );
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return text;
  }
}

const uuid = () => randomUUID();

// --- Construtor de blocos (o "schema" dos formulários Tally) ---------------
// Estruturas VALIDADAS empiricamente contra a API real (julho 2026):
//   FORM_TITLE      groupType TEXT         payload {html}
//   TITLE (rótulo)  groupType QUESTION     payload {html}   -> grupo PRÓPRIO, separado do input
//   inputs simples  groupType = tipo       payload {isRequired, placeholder?}
//   LINEAR_SCALE    groupType LINEAR_SCALE payload {isRequired, start, end, step}
//   RATING          groupType RATING       payload {isRequired}
//   opções          cada opção é 1 bloco; todas partilham o groupUuid; groupType = tipo do campo;
//                   payload {index, text, isFirst, isLast}  (isFirst/isLast são OBRIGATÓRIOS)
//   HIDDEN_FIELDS   payload {hiddenFields: [{uuid, name}]}
const SIMPLE_INPUTS = {
  text: "INPUT_TEXT", short_text: "INPUT_TEXT",
  textarea: "TEXTAREA", long_text: "TEXTAREA",
  email: "INPUT_EMAIL",
  number: "INPUT_NUMBER",
  phone: "INPUT_PHONE_NUMBER",
  url: "INPUT_LINK", link: "INPUT_LINK",
  date: "INPUT_DATE",
  time: "INPUT_TIME",
  file: "FILE_UPLOAD", file_upload: "FILE_UPLOAD",
  rating: "RATING",
};
// Campos de opções -> [groupType, optionType]
const OPTION_FIELDS = {
  dropdown: ["DROPDOWN", "DROPDOWN_OPTION"],
  select: ["DROPDOWN", "DROPDOWN_OPTION"],
  multiple_choice: ["MULTIPLE_CHOICE", "MULTIPLE_CHOICE_OPTION"],
  radio: ["MULTIPLE_CHOICE", "MULTIPLE_CHOICE_OPTION"],
  checkboxes: ["CHECKBOXES", "CHECKBOX"],
};

function titleBlock(label) {
  return { uuid: uuid(), type: "TITLE", groupUuid: uuid(), groupType: "QUESTION", payload: { html: String(label) } };
}

function optionBlocks(groupType, optionType, options, { required = false } = {}) {
  // O "obrigatório" de perguntas de opções vive no payload de CADA opção
  // (gramática do builder oficial do Tally, confirmada nos templates).
  const g = uuid();
  const n = options.length;
  return options.map((opt, i) => ({
    uuid: uuid(),
    type: optionType,
    groupUuid: g,
    groupType,
    payload: { index: i, isRequired: required, text: String(opt), isFirst: i === 0, isLast: i === n - 1 },
  }));
}

function fieldBlocks(f) {
  const raw = String(f.type || "text").toLowerCase();

  // Parágrafo de texto (instrução/legenda), sem pergunta associada.
  if (raw === "paragraph" || raw === "note" || raw === "text_block") {
    const html = f.text ?? f.label ?? f.title ?? "";
    return [{ uuid: uuid(), type: "TEXT", groupUuid: uuid(), groupType: "TEXT", payload: { html: String(html) } }];
  }

  // Quebra de página (com hasProgressBar nas settings dá formulário multipágina
  // com barra de progresso). Regra da API: não pode ser o último bloco.
  if (raw === "page_break" || raw === "page") {
    return [{ uuid: uuid(), type: "PAGE_BREAK", groupUuid: uuid(), groupType: "PAGE_BREAK", payload: {} }];
  }

  const label = f.label ?? f.title ?? "";
  const out = [];
  if (label) out.push(titleBlock(label));

  if (SIMPLE_INPUTS[raw]) {
    const type = SIMPLE_INPUTS[raw];
    const payload = { isRequired: !!f.required };
    if (f.placeholder) payload.placeholder = String(f.placeholder);
    out.push({ uuid: uuid(), type, groupUuid: uuid(), groupType: type, payload });
    return out;
  }

  if (raw === "linear_scale" || raw === "scale") {
    const start = Number.isFinite(f.start) ? f.start : Number.isFinite(f.min) ? f.min : 1;
    const end = Number.isFinite(f.end) ? f.end : Number.isFinite(f.max) ? f.max : 5;
    const step = Number.isFinite(f.step) ? f.step : 1;
    const payload = { isRequired: !!f.required, start, end, step };
    // Rótulos dos extremos: exigem o par has*Label + *Label (gramática do builder oficial).
    if (f.leftLabel) { payload.hasLeftLabel = true; payload.leftLabel = String(f.leftLabel); }
    if (f.rightLabel) { payload.hasRightLabel = true; payload.rightLabel = String(f.rightLabel); }
    out.push({
      uuid: uuid(), type: "LINEAR_SCALE", groupUuid: uuid(), groupType: "LINEAR_SCALE",
      payload,
    });
    return out;
  }

  if (OPTION_FIELDS[raw]) {
    const opts = Array.isArray(f.options) ? f.options : [];
    if (opts.length === 0) throw new Error(`O campo "${label || raw}" é de opções mas não tem "options".`);
    const [groupType, optionType] = OPTION_FIELDS[raw];
    out.push(...optionBlocks(groupType, optionType, opts, { required: !!f.required }));
    return out;
  }

  const valid = [...Object.keys(SIMPLE_INPUTS), "linear_scale", ...Object.keys(OPTION_FIELDS)];
  throw new Error(`Tipo de campo desconhecido: "${f.type}". Válidos: ${valid.join(", ")}`);
}

function buildBlocks(title, fields = [], { hiddenFields, subtitle, logo, cover, buttonLabel } = {}) {
  // logo/cover/button vivem no payload do FORM_TITLE (validado empiricamente;
  // o renderer honra-os: preload das imagens, cover vira og:image).
  const titlePayload = { html: String(title || "Sem título") };
  if (logo) titlePayload.logo = String(logo);
  if (cover) {
    titlePayload.cover = String(cover);
    titlePayload.coverSettings = { objectPositionYPercent: 50 };
  }
  if (buttonLabel) titlePayload.button = { label: String(buttonLabel) };
  const blocks = [
    { uuid: uuid(), type: "FORM_TITLE", groupUuid: uuid(), groupType: "TEXT", payload: titlePayload },
  ];
  // Subtítulo: bloco TEXT logo abaixo do título (validado contra a API).
  if (subtitle) {
    blocks.push({ uuid: uuid(), type: "TEXT", groupUuid: uuid(), groupType: "TEXT", payload: { html: String(subtitle) } });
  }
  if (Array.isArray(hiddenFields) && hiddenFields.length) {
    blocks.push({
      uuid: uuid(), type: "HIDDEN_FIELDS", groupUuid: uuid(), groupType: "HIDDEN_FIELDS",
      payload: { hiddenFields: hiddenFields.map((name) => ({ uuid: uuid(), name: String(name) })) },
    });
  }
  for (const f of fields) blocks.push(...fieldBlocks(f));
  return blocks;
}

function formLinks(id) {
  return {
    edit_url: `https://tally.so/forms/${id}/edit`,
    public_url: `https://tally.so/r/${id}`,
  };
}

// --- Definição das ferramentas --------------------------------------------
const TOOLS = [
  {
    name: "tally_whoami",
    description:
      "Devolve os dados da conta Tally ligada (utilizador, organização, plano). Usa para confirmar que a API key funciona.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tally_list_workspaces",
    description: "Lista os workspaces da conta. Os formulários vivem dentro de um workspace.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tally_list_forms",
    description: "Lista os formulários existentes (com id, nome, estado e nº de respostas).",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "Página (opcional)." },
        limit: { type: "integer", description: "Itens por página (opcional)." },
        workspaceId: { type: "string", description: "Filtrar por workspace (opcional)." },
      },
    },
  },
  {
    name: "tally_get_form",
    description:
      "Devolve um formulário completo pelo id, com todos os blocos e definições. Útil para inspecionar a estrutura real de um formulário.",
    inputSchema: {
      type: "object",
      properties: { formId: { type: "string", description: "ID do formulário." } },
      required: ["formId"],
    },
  },
  {
    name: "tally_create_form",
    description:
      "Cria um formulário a partir de uma lista simples de campos. Por defeito fica em DRAFT (não vai público até publicares). " +
      "Tipos de campo: text, textarea, email, number, phone, url, date, time, file, rating, linear_scale, dropdown, multiple_choice, checkboxes, paragraph (texto solto) e page_break (nova página; combinar com progressBar). " +
      "Campos de opções (dropdown/multiple_choice/checkboxes) exigem 'options'; 'required' aplica-se a qualquer campo. " +
      "linear_scale aceita start/end/step (por defeito 1 a 5) e leftLabel/rightLabel (rótulos dos extremos). " +
      "Para lógica condicional (CONDITIONAL_LOGIC + isHidden), thank-you page custom (PAGE_BREAK com isThankYouPage) e texto formatado (safeHTMLSchema), usar tally_create_form_raw com a gramática nativa. " +
      "Único limite conhecido: máximo de seleções nos checkboxes não existe na gramática.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Título do formulário." },
        subtitle: { type: "string", description: "Subtítulo/descrição opcional, aparece abaixo do título." },
        language: { type: "string", description: "Idioma do formulário (ex.: 'pt' para Português)." },
        logo: { type: "string", description: "URL do logo, aparece no topo do formulário (opcional)." },
        cover: { type: "string", description: "URL da imagem de capa; também vira og:image do link (opcional)." },
        buttonLabel: { type: "string", description: "Texto do botão de submissão (ex.: 'Enviar respostas')." },
        progressBar: { type: "boolean", description: "Barra de progresso (usar com campos page_break)." },
        styles: {
          type: "object",
          description: "Estilo visual. Chaves que o renderer honra: theme:'CUSTOM', color, buttonColor, backgroundColor, accentColor (hex), customFont:{family:'<Google Font>'}, customCss:'<css>'. NUNCA usar a chave 'font' (parte a página pública).",
        },
        fields: {
          type: "array",
          description: "Lista de campos, por ordem.",
          items: {
            type: "object",
            properties: {
              type: { type: "string", description: "Tipo do campo (ver descrição da ferramenta)." },
              label: { type: "string", description: "Rótulo/pergunta." },
              required: { type: "boolean", description: "Obrigatório? (por defeito false)." },
              placeholder: { type: "string", description: "Texto de ajuda (opcional)." },
              options: {
                type: "array",
                items: { type: "string" },
                description: "Opções (só para dropdown/multiple_choice/checkboxes).",
              },
              start: { type: "number", description: "linear_scale: valor inicial (por defeito 1)." },
              end: { type: "number", description: "linear_scale: valor final (por defeito 5)." },
              step: { type: "number", description: "linear_scale: incremento (por defeito 1)." },
              leftLabel: { type: "string", description: "linear_scale: rótulo do extremo esquerdo (ex.: 'Fraca')." },
              rightLabel: { type: "string", description: "linear_scale: rótulo do extremo direito (ex.: 'Excelente')." },
            },
            required: ["type"],
          },
        },
        hiddenFields: {
          type: "array",
          items: { type: "string" },
          description: "Campos ocultos preenchidos por URL (ex.: ['email','nome'] recebe ?email=...&nome=...).",
        },
        status: {
          type: "string",
          description: "DRAFT (por defeito) ou PUBLISHED. Só usa PUBLISHED quando a pessoa disser 'publica'.",
        },
        workspaceId: { type: "string", description: "Workspace destino (opcional)." },
      },
      required: ["title", "fields"],
    },
  },
  {
    name: "tally_create_form_raw",
    description:
      "Cria um formulário com um array de 'blocks' já no formato nativo do Tally (poder total, para casos que o construtor simples não cobre). Fica DRAFT por defeito.",
    inputSchema: {
      type: "object",
      properties: {
        blocks: { type: "array", description: "Array de blocos no formato nativo Tally.", items: { type: "object" } },
        status: { type: "string", description: "DRAFT (por defeito) ou PUBLISHED." },
        workspaceId: { type: "string" },
        settings: { type: "object", description: "Definições do formulário (opcional)." },
      },
      required: ["blocks"],
    },
  },
  {
    name: "tally_update_form",
    description:
      "Atualiza um formulário (estado, blocos ou definições). Para PUBLICAR um rascunho: status='PUBLISHED'. " +
      "Nota: se enviares 'blocks', tens de enviar TODOS os blocos, não só os novos.",
    inputSchema: {
      type: "object",
      properties: {
        formId: { type: "string", description: "ID do formulário." },
        status: { type: "string", description: "Novo estado: DRAFT / PUBLISHED." },
        blocks: { type: "array", items: { type: "object" }, description: "Conjunto COMPLETO de blocos (opcional)." },
        settings: { type: "object", description: "Definições (opcional)." },
      },
      required: ["formId"],
    },
  },
  {
    name: "tally_delete_form",
    description: "Move um formulário para o lixo (reversível no Tally). Pede sempre confirmação à pessoa antes de usar.",
    inputSchema: {
      type: "object",
      properties: { formId: { type: "string", description: "ID do formulário a apagar." } },
      required: ["formId"],
    },
  },
  {
    name: "tally_list_submissions",
    description: "Lista as respostas (submissions) de um formulário.",
    inputSchema: {
      type: "object",
      properties: {
        formId: { type: "string", description: "ID do formulário." },
        page: { type: "integer", description: "Página (opcional)." },
        filter: { type: "string", description: "Filtro (ex.: 'completed'), opcional." },
      },
      required: ["formId"],
    },
  },
];

// --- Servidor MCP ----------------------------------------------------------
const server = new Server(
  { name: "tally-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: a = {} } = req.params;
  try {
    let result;
    switch (name) {
      case "tally_whoami":
        result = await tally("GET", "/users/me");
        break;
      case "tally_list_workspaces":
        result = await tally("GET", "/workspaces");
        break;
      case "tally_list_forms":
        result = await tally("GET", "/forms", {
          params: { page: a.page, limit: a.limit, workspaceId: a.workspaceId },
        });
        break;
      case "tally_get_form":
        result = await tally("GET", `/forms/${a.formId}`);
        break;
      case "tally_list_submissions":
        result = await tally("GET", `/forms/${a.formId}/submissions`, {
          params: { page: a.page, filter: a.filter },
        });
        break;
      case "tally_create_form": {
        const status = String(a.status || "DRAFT").toUpperCase();
        const blocks = buildBlocks(a.title, a.fields || [], {
          hiddenFields: a.hiddenFields, subtitle: a.subtitle,
          logo: a.logo, cover: a.cover, buttonLabel: a.buttonLabel,
        });
        const body = { status, blocks };
        if (a.workspaceId) body.workspaceId = a.workspaceId;
        const settings = { ...(a.settings || {}) };
        if (a.language) settings.language = a.language;
        if (a.progressBar !== undefined) settings.hasProgressBar = !!a.progressBar;
        if (a.styles) settings.styles = a.styles;
        if (Object.keys(settings).length) body.settings = settings;
        const form = await tally("POST", "/forms", { body });
        result = { ...form, ...(form && form.id ? formLinks(form.id) : {}) };
        break;
      }
      case "tally_create_form_raw": {
        const status = String(a.status || "DRAFT").toUpperCase();
        const body = { status, blocks: a.blocks };
        if (a.workspaceId) body.workspaceId = a.workspaceId;
        if (a.settings) body.settings = a.settings;
        const form = await tally("POST", "/forms", { body });
        result = { ...form, ...(form && form.id ? formLinks(form.id) : {}) };
        break;
      }
      case "tally_update_form": {
        const body = {};
        if (a.status) body.status = String(a.status).toUpperCase();
        if (a.blocks) body.blocks = a.blocks;
        if (a.settings) body.settings = a.settings;
        const form = await tally("PATCH", `/forms/${a.formId}`, { body });
        result = { ...form, ...formLinks(a.formId) };
        break;
      }
      case "tally_delete_form": {
        const r = await tally("DELETE", `/forms/${a.formId}`);
        result = r && Object.keys(r).length ? r : { deleted: true, formId: a.formId };
        break;
      }
      default:
        throw new Error(`Ferramenta desconhecida: ${name}`);
    }
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    return { content: [{ type: "text", text: `Erro: ${err.message}` }], isError: true };
  }
});

// --- Arranque (só quando corrido diretamente; importável em testes) --------
export { tally, buildBlocks, formLinks, TOOLS };

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[tally-mcp] pronto.");
}
