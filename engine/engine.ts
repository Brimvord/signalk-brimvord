import type { AnyDefinition, Format, Kind, Step } from './kinds/kind.ts';
import { type Calendar, createCalendar } from './time-zone.ts';
import type {
  Change,
  DefinitionError,
  Engine,
  EngineOptions,
  EngineState,
  Explanation,
  Measurement,
  SavedComputed,
  Value,
} from './types.ts';
import { validate } from './validate.ts';

/**
 * Measurements further ahead of `now` than this are ignored. Without it, one
 * measurement from a clock set wrong would hide every later one.
 */
const MAX_AHEAD_MS = 5 * 60 * 1000;

// The same pattern as `timestamp` in contracts/v1/common.schema.json.
const TIMESTAMP =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;

interface InputEvent {
  /** null when there is no input, only time that has passed. */
  key: string | null;
  value: Value;
  ts: number;
}

interface Node {
  definition: AnyDefinition;
  kind: Kind;
  state: SavedComputed;
  /** Place in the order of dependencies. */
  position: number;
  /** The computed data points that use this one, and under which key. */
  dependents: Target[];
  /** Input that has not been handled yet. Empty between updates. */
  queue: InputEvent[];
}

/** A change, and its time as a number to sort by. */
interface TimedChange {
  at: number;
  change: Change;
}

interface Target {
  node: Node;
  key: string;
}

export class InvalidDefinitionsError extends Error {
  readonly errors: DefinitionError[];

  constructor(errors: DefinitionError[]) {
    super(errors.map((e) => `${e.id ?? `#${e.index}`}${e.path}: ${e.message}`).join('\n'));
    this.name = 'InvalidDefinitionsError';
    this.errors = errors;
  }
}

export function create(
  format: Format,
  definitions: readonly AnyDefinition[],
  savedState?: EngineState | null,
  { timeZone = 'UTC' }: EngineOptions = {},
): Engine {
  const calendar = createCalendar(timeZone);
  const errors = validate(format, definitions);
  if (errors.length > 0) throw new InvalidDefinitionsError(errors);

  const saved = savedState?.version === 1 ? savedState.computed : {};
  const nodes = new Map<string, Node>();
  for (const definition of copy(definitions)) {
    const kind = format.kinds.get(definition.kind)!;
    const signature = canonicalJson([
      definition.kind,
      definition.inputs,
      kind.signature(definition),
    ]);
    const state = {
      signature,
      value: null,
      changedAt: null,
      clock: null,
      inputs: {},
      memory: null,
    };
    nodes.set(definition.id, { definition, kind, state, position: 0, dependents: [], queue: [] });
  }

  const signals = new Map<string, Target[]>();
  for (const node of nodes.values()) {
    for (const input of node.definition.inputs) {
      const target = { node, key: input.key };
      if ('computedId' in input) {
        nodes.get(input.computedId)!.dependents.push(target);
      } else {
        const id = signalId(input);
        const targets = signals.get(id);
        if (targets) targets.push(target);
        else signals.set(id, [target]);
      }
    }
  }
  const order = sortByDependencies(nodes);
  const timed = order.filter(({ kind }) => kind.tick);

  // What uses a computed data point that starts again must do so too. It would
  // otherwise keep a result from a value that no longer exists.
  const restored = new Set<string>();
  for (const [position, node] of order.entries()) {
    node.position = position;
    const { id, inputs } = node.definition;
    const previous = saved[id];
    if (
      previous?.signature === node.state.signature &&
      inputs.every((input) => !('computedId' in input) || restored.has(input.computedId))
    ) {
      node.state = copy(previous);
      restored.add(id);
    }
  }

  return {
    update(measurements, now) {
      const nowMs = parseTimestamp(now);
      if (nowMs === null) throw new TypeError('now must be an RFC 3339 timestamp');

      // Measurements can come long after they were made. The time that has passed on
      // board is then that of the latest one, and not `now`.
      let passed = measurements.length === 0 ? nowMs : -Infinity;
      const events: { targets: Target[]; value: Value; ts: number }[] = [];
      for (const measurement of measurements) {
        const targets = signals.get(signalId(measurement));
        if (!targets && timed.length === 0) continue;
        const ts = parseTimestamp(measurement.ts);
        if (ts === null || ts > nowMs + MAX_AHEAD_MS) continue;
        passed = Math.max(passed, ts);
        if (!targets) continue;
        events.push({ targets, value: toValue(measurement.value), ts });
      }
      events.sort((a, b) => a.ts - b.ts);

      // Measurements with the same time are handled together, so that a computed
      // data point never sees only some of them.
      const changes: TimedChange[] = [];
      const waiting: Node[] = [];
      for (let i = 0; i < events.length;) {
        const { ts } = events[i]!;
        for (; i < events.length && events[i]!.ts === ts; i++) {
          const { targets, value } = events[i]!;
          for (const { node, key } of targets) {
            const last = node.state.inputs[key];
            if (last && ts <= last.ts) continue; // sent again, or older than what is known
            node.state.inputs[key] = { value: last?.value ?? null, ts };
            enqueue(waiting, node, { key, value, ts });
          }
        }
        while (waiting.length > 0) run(waiting.shift()!, waiting, changes, calendar);
      }
      if (passed > -Infinity) {
        for (const node of timed) enqueue(waiting, node, { key: null, value: null, ts: passed });
        while (waiting.length > 0) run(waiting.shift()!, waiting, changes, calendar);
      }

      return changes.sort((a, b) => a.at - b.at).map(({ change }) => change);
    },

    current: () =>
      [...nodes].map(([id, node]) => {
        const { definition, kind, state } = node;
        const explanation = kind.explain?.(definition, inputValues(node), state.memory);
        return {
          id,
          value: state.value,
          ts: state.changedAt === null ? null : formatTimestamp(state.changedAt),
          ...(explanation && { explanation }),
        };
      }),

    getState: () => ({
      version: 1,
      computed: copy(Object.fromEntries([...nodes].map(([id, { state }]) => [id, state]))),
    }),
  };
}

/**
 * Gives a node input to handle. `waiting` has the nodes with input in the order of
 * dependencies, so that only those are visited.
 */
function enqueue(waiting: Node[], node: Node, event: InputEvent): void {
  if (node.queue.length === 0) {
    let i = waiting.length;
    while (i > 0 && waiting[i - 1]!.position > node.position) i--;
    waiting.splice(i, 0, node);
  }
  node.queue.push(event);
}

/** Handles the queue of a node, and passes the result on to its dependents. */
function run(node: Node, waiting: Node[], changes: TimedChange[], calendar: Calendar): void {
  const { definition, kind, state, dependents, queue } = node;
  const pass = (value: Value, ts: number) => {
    for (const { node, key } of dependents) enqueue(waiting, node, { key, value, ts });
  };
  const apply = (step: Step, explain: (held?: boolean) => Explanation | undefined) => {
    state.memory = step.memory;
    for (const { value, ts: at, held, explanation = explain(held) } of step.changes) {
      const change: Change = {
        id: definition.id,
        value,
        ts: formatTimestamp(at),
        previous: state.value,
      };
      if (explanation) change.explanation = explanation;
      changes.push({ at, change });
      state.value = value;
      state.changedAt = at;
      pass(value, at);
    }
  };

  if (queue.length > 1) queue.sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < queue.length;) {
    const { ts } = queue[i]!;
    // Only a pending change, which is in the memory, can be held.
    const before = kind.explain && state.memory !== null ? inputValues(node) : null;
    let measured = false;
    let ticked = false;
    for (; i < queue.length && queue[i]!.ts === ts; i++) {
      const { key, value } = queue[i]!;
      if (key === null) ticked = true;
      else {
        state.inputs[key] = { value, ts };
        measured = true;
      }
    }
    if (measured) {
      // Inputs can be behind each other, but time never goes backwards.
      const clock = Math.max(ts, state.clock ?? ts);
      state.clock = clock;
      const inputs = inputValues(node);
      const step = kind.step(definition, state, inputs, clock, calendar);
      apply(step, (held) =>
        kind.explain?.(definition, held && before ? before : inputs, step.memory),
      );
      // An unchanged value is passed on too: to the dependents it is a new
      // measurement, which a minimum duration needs in order to pass.
      if (step.changes.at(-1)?.ts !== clock) pass(state.value, clock);
    }
    if (ticked) apply(kind.tick!(definition, state, ts, calendar), () => undefined);
  }
  queue.length = 0;
}

function inputValues({ definition, state }: Node): { [key: string]: Value } {
  const inputs: { [key: string]: Value } = {};
  for (const { key } of definition.inputs) inputs[key] = state.inputs[key]?.value ?? null;
  return inputs;
}

/** Every node after the ones it depends on. The definitions have no cycles. */
function sortByDependencies(nodes: ReadonlyMap<string, Node>): Node[] {
  const sorted = new Set<Node>();
  const visit = (node: Node) => {
    if (sorted.has(node)) return;
    for (const input of node.definition.inputs) {
      if ('computedId' in input) visit(nodes.get(input.computedId)!);
    }
    sorted.add(node);
  };
  for (const node of nodes.values()) visit(node);
  return [...sorted];
}

const signalId = ({ path, source }: Pick<Measurement, 'path' | 'source'>) => `${path}\n${source}`;

/** A signal is always used as a number. */
const toValue = (value: unknown): Value =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function parseTimestamp(text: string): number | null {
  const upper = String(text).toUpperCase();
  const ms = TIMESTAMP.test(upper) ? Date.parse(upper) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

const formatTimestamp = (ms: number) => new Date(ms).toISOString();

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** JSON with sorted keys: a database may return the same object in another order. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
}
