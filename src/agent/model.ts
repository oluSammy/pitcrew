import type Anthropic from "@anthropic-ai/sdk";

// Narrow port over the model API, mirroring GitHubApi/SandboxRunner: the loop
// depends on this interface, production wires the Anthropic adapter from
// ./anthropic.ts, and tests inject a scripted fake. Unlike GitHubApi, the
// message/tool shapes are the SDK's own types — they are pure data with no
// I/O coupling, so re-declaring them would only lose type safety. The port
// narrows *operations*: one method, no client or model configuration surface.
export interface ModelRequest {
	system: string;
	messages: Anthropic.MessageParam[];
	tools: Anthropic.Tool[];
	maxTokens: number;
	toolChoice?: Anthropic.MessageCreateParams["tool_choice"];
}

export interface AgentModel {
	create(request: ModelRequest): Promise<Anthropic.Message>;
}

// The one error type diagnosis raises. Budget exhaustion, tool failures, and
// invalid verdict attempts are all handled inside the loop; this surfaces
// only when no verdict can be produced at all (refusals, a model that will
// not emit a valid verdict even when forced).
export class DiagnosisError extends Error {
	constructor(
		message: string,
		readonly cause?: unknown,
	) {
		super(message);
		this.name = "DiagnosisError";
	}
}
