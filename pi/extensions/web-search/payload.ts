export const WEB_SEARCH_TOOL_NAME = "web_search";

export type WebSearchBackend = "anthropic" | "openai";

export interface WebSearchModel {
	provider: string;
	api: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getWebSearchBackend(model: WebSearchModel | undefined): WebSearchBackend | undefined {
	if (model?.api === "anthropic-messages") return "anthropic";
	if (model?.api === "openai-responses") return "openai";
	return undefined;
}

function rewriteTool(tool: unknown, backend: WebSearchBackend): unknown {
	if (!isRecord(tool) || tool.name !== WEB_SEARCH_TOOL_NAME) return tool;

	if (backend === "anthropic" && Object.hasOwn(tool, "input_schema") && !Object.hasOwn(tool, "type")) {
		return { type: "web_search_20250305", name: WEB_SEARCH_TOOL_NAME };
	}

	if (backend === "openai" && tool.type === "function") {
		return { type: "web_search" };
	}

	return tool;
}

function rewriteTools(tools: unknown[], backend: WebSearchBackend): unknown[] {
	const rewritten = tools.map((tool) => rewriteTool(tool, backend));
	return rewritten.some((tool, index) => tool !== tools[index]) ? rewritten : tools;
}

// Pi declares OpenAI tools in `additional_tools` items of the conversation. The API silently ignores
// a hosted tool there, so the search leaves its item for the request's own `tools`, where it works.
function takeFromInput(input: unknown[]): unknown[] {
	let changed = false;
	const rewritten = input.flatMap((item) => {
		if (!isRecord(item) || item.type !== "additional_tools" || !Array.isArray(item.tools)) return [item];
		const tools = item.tools.filter((tool) => rewriteTool(tool, "openai") === tool);
		if (tools.length === item.tools.length) return [item];
		changed = true;
		return tools.length > 0 ? [{ ...item, tools }] : [];
	});
	return changed ? rewritten : input;
}

export function rewriteWebSearchPayload(payload: unknown, backend: WebSearchBackend): unknown {
	if (!isRecord(payload)) return payload;
	if (backend === "openai" && Array.isArray(payload.input)) {
		const input = takeFromInput(payload.input);
		if (input !== payload.input) {
			const tools = Array.isArray(payload.tools) ? rewriteTools(payload.tools, backend) : [];
			const present = tools.some((tool) => isRecord(tool) && tool.type === "web_search");
			return { ...payload, input, tools: present ? tools : [...tools, { type: "web_search" }] };
		}
	}
	if (!Array.isArray(payload.tools)) return payload;
	const tools = rewriteTools(payload.tools, backend);
	return tools === payload.tools ? payload : { ...payload, tools };
}
