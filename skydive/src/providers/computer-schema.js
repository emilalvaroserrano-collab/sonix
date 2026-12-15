/**
 * The computer toolset as one OpenAI-style function, for providers without a native computer tool.
 *
 * `action` names one of the 17 computer-toolset members; the other fields are the member's
 * arguments. Every field is required and nullable so that providers can enforce the schema
 * (`strict`); null fields are dropped before the call reaches the safety gate.
 */
import { KNOWN_TOOLS } from '../safety.js';

const nullable = (type, extra = {}) => ({ type: [type, 'null'], ...extra });
const point = (description) => nullable('array', { items: { type: 'number' }, description });

const PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: [...KNOWN_TOOLS], description: 'The computer action to perform.' },
    coordinate: point('[x, y] in screenshot pixels: the target of clicks, mouse_move and scroll, and the end of left_click_drag.'),
    start_coordinate: point('[x, y] where left_click_drag starts.'),
    region: nullable('array', { items: { type: 'number' }, description: '[x0, y0, x1, y1] to inspect at full resolution (zoom).' }),
    text: nullable('string', { description: 'Text to type (type), or keys to press (key, hold_key, e.g. "ctrl+s"). For clicks, modifier keys to hold.' }),
    scroll_direction: { type: ['string', 'null'], enum: ['up', 'down', 'left', 'right', null], description: 'Direction for scroll.' },
    scroll_amount: nullable('integer', { description: 'Number of scroll steps (0-100).' }),
    duration: nullable('number', { description: 'Seconds, for wait and hold_key.' }),
    repeat: nullable('integer', { description: 'How many times to press the key combination (key, 1-100).' }),
  },
  additionalProperties: false,
};
PARAMETERS.required = Object.keys(PARAMETERS.properties);

export const COMPUTER_FUNCTION = Object.freeze({
  type: 'function',
  function: {
    name: 'computer',
    description:
      'Operate the computer: take screenshots, move and click the mouse, type, press keys, scroll and wait. ' +
      'Set `action` and the fields that action uses; set every other field to null. Coordinates are pixels in ' +
      'the most recent screenshot. Take a screenshot after acting to verify the result.',
    parameters: PARAMETERS,
    strict: true,
  },
});

/** True when `schema` meets strict function-calling rules at its top level. */
function strictCompatible(schema) {
  if (!schema || schema.type !== 'object' || schema.additionalProperties !== false) return false;
  const keys = Object.keys(schema.properties ?? {});
  const required = new Set(schema.required ?? []);
  return keys.every((k) => required.has(k));
}

/**
 * Wrap a provider-neutral ToolSpec as an OpenAI function. `strict` is set only when asked and the
 * schema allows it (all properties required, no additional properties); otherwise it is omitted.
 * @param {import('../types.js').ToolSpec} spec
 */
export function toFunction(spec, { strict = false } = {}) {
  const fn = { name: spec.name, description: spec.description, parameters: spec.input_schema };
  if (strict && strictCompatible(spec.input_schema)) fn.strict = true;
  return { type: 'function', function: fn };
}

/** The computer function as sent to a provider: strict, or without the strict flag. */
export function computerFunction({ strict = false } = {}) {
  if (strict) return COMPUTER_FUNCTION;
  const { strict: _omit, ...fn } = COMPUTER_FUNCTION.function;
  return { type: 'function', function: fn };
}

/**
 * Turn parsed `computer` function arguments into a ToolCall name and input.
 * @returns {{name: string, input: Record<string, any>}}
 */
export function fromComputerArgs(obj) {
  const { action, ...rest } = obj ?? {};
  const input = {};
  for (const [k, v] of Object.entries(rest)) if (v !== null && v !== undefined) input[k] = v;
  return { name: action, input };
}
