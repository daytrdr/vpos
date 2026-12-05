// What the Workshop and the OpenCode harness hand each other over RPC. Types only, so the Workshop
// takes them with `import type` and none of OpenCode reaches its bundle.

/** A kernel tool, declared to OpenCode under its own name. */
export type HarnessTool = {
  name: string;
  description: string;
  /** The tool's parameters, as JSON Schema. */
  parameters: Record<string, unknown>;
};

/**
 * One model response, as OpenCode is handed it: what it needs to go on, and no more of the turn.
 * The model never reads OpenCode's copy of the conversation, only the kernel's, so OpenCode is
 * handed none of the response's text, and none of a tool's result (see HarnessToolResult).
 */
export type HarnessStep = {
  /** Whether OpenCode must stop: the kernel ended the turn, or the response ended it. */
  end: boolean;
  /** The calls OpenCode is to run, by id, with the arguments its tool schemas check. */
  toolCalls: {id: string, name: string, arguments: string}[];
};

/** A tool call's outcome, as OpenCode is handed it: the result itself stays with the kernel. */
export type HarnessToolResult = {
  /** Whether OpenCode must stop now rather than ask the model again. */
  end: boolean;
};

/**
 * One pass of a Workshop turn, as the harness calls back into it: `model()` for each model
 * request, `tool()` for each tool call, and `idle()` whenever OpenCode would stop. The Workshop's
 * `OpenCodeTurn` implements it.
 */
export interface HarnessTurn {
  /** Makes the turn's next model request, and returns the response for OpenCode to act on. */
  model(): Promise<HarnessStep>;
  /** Runs a tool call of the latest response. */
  tool(): Promise<HarnessToolResult>;
  /** Called when OpenCode stops. Returns whether the turn goes on. */
  idle(): Promise<boolean>;
}
