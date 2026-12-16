/**
 * Shared JSDoc types for Sonix Skydive. Import-only; no runtime exports.
 *
 * @typedef {{id: string, name: string, input: Record<string, any>}} ToolCall
 *   One action the model asked for. `name` is a computer-toolset member
 *   (e.g. "left_click"), a Skydive custom tool ("click_element", "wait_for_text") or an
 *   executor tool (e.g. "navigate" on browser executors).
 *
 * @typedef {{id: string, text?: string, png?: Buffer, isError?: boolean, extraText?: string}} ToolResult
 *   Outcome of one ToolCall, returned to the provider in call order.
 *
 * @typedef {{png: Buffer, width: number, height: number, note?: string}} Shot
 *   A screenshot in model space (already downscaled to the model's limits); `note` is
 *   optional text sent with it (the detected-elements list).
 *
 * @typedef {{calls: ToolCall[], text: string, done: boolean}} Step
 *   One model turn: narration text plus the actions to run.
 *
 * @typedef {{signal?: AbortSignal, note?: string}} StepOptions
 *   `note` is extra user text sent with this turn (human steering); providers append it after the
 *   tool results of the same user turn.
 *
 * @typedef {{name: string, description: string, input_schema: object}} ToolSpec
 *   A provider-neutral custom tool (JSON Schema input). Claude takes it as-is; OpenAI-compatible
 *   providers wrap it as a function.
 *
 * @typedef {object} Provider
 * @property {(instruction: string, shot: Shot, opts?: StepOptions) => Promise<Step>} start
 * @property {(results: ToolResult[], opts?: StepOptions) => Promise<Step>} step
 * @property {(req: {system: string, prompt: string, schema: object, signal?: AbortSignal}) => Promise<object>} [complete]
 *   One structured-output call outside the conversation (planning, reports). Returns parsed JSON.
 * @property {() => string|null} [escalate]
 *   Raise reasoning effort one level for later turns; returns the new level, or null at the top.
 *
 * @typedef {object} Executor
 * @property {{width: number, height: number}} screen  Model-space screen size.
 * @property {() => Promise<Shot>} screenshot
 * @property {(call: ToolCall, opts?: {signal?: AbortSignal}) => Promise<{text?: string, png?: Buffer}>} perform
 * @property {ToolSpec[]} [tools]  Extra tools this executor implements in `perform` (e.g. navigate).
 * @property {(png: Buffer, opts: {forModel: boolean}) => Promise<{note: string, elements: object[]}|null>} [annotate]
 *   Element grounding from the executor itself (browser executors read the DOM instead of OCR).
 * @property {() => Promise<void>|void} [close]
 *
 * @typedef {'desktop'|'playwright'|'selenium'|'browser_use'|'midscene'} AgentKind
 *
 * @typedef {{provider: string, model: string}} Engine
 *   A resolved model choice, e.g. {provider: 'openai', model: 'gpt-5'}. Written "openai:gpt-5".
 */
export {};
