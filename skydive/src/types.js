/**
 * Shared JSDoc types for Sonix Skydive. Import-only; no runtime exports.
 *
 * @typedef {{id: string, name: string, input: Record<string, any>}} ToolCall
 *   One action the model asked for. `name` is a computer-toolset member
 *   (e.g. "left_click") or a Skydive custom tool ("click_element", "wait_for_text").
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
 * @typedef {object} Provider
 * @property {(instruction: string, shot: Shot) => Promise<Step>} start
 * @property {(results: ToolResult[]) => Promise<Step>} step
 *
 * @typedef {object} Executor
 * @property {{width: number, height: number}} screen  Model-space screen size.
 * @property {() => Promise<Shot>} screenshot
 * @property {(call: ToolCall) => Promise<{text?: string, png?: Buffer}>} perform
 */
export {};
