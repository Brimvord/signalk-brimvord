import type { AnyDefinition, Format, Inputs, Kind } from './kinds/kind.ts';
import {
  copy,
  inputValues,
  project,
  type Result,
  type Source,
  takeNew,
  takeUntil,
} from './projection.ts';
import { type Calendar, createCalendar } from './time-zone.ts';
import type {
  Change,
  DefinitionError,
  Engine,
  EngineOptions,
  EngineState,
  Explanation,
  Horizon,
  Json,
  Measurement,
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
  key: string;
  value: Value;
  ts: number;
}

interface Node extends Source {
  kind: Kind;
  sources: Map<string, Node>;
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
    nodes.set(definition.id, {
      definition,
      kind,
      state,
      position: 0,
      sources: new Map(),
      dependents: [],
      queue: [],
    });
  }

  const signals = new Map<string, Target[]>();
  for (const node of nodes.values()) {
    for (const input of node.definition.inputs) {
      const target = { node, key: input.key };
      if ('computedId' in input) {
        const source = nodes.get(input.computedId)!;
        source.dependents.push(target);
        node.sources.set(input.key, source);
      } else {
        const id = signalId(input);
        const targets = signals.get(id);
        if (targets) targets.push(target);
        else signals.set(id, [target]);
      }
    }
  }
  const order = sortByDependencies(nodes);
  const hasTimed = order.some(({ kind }) => kind.sample);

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

  let horizon: Horizon | undefined =
    savedState?.version === 1 && savedState.horizon ? { ...savedState.horizon } : undefined;

  return {
    update(measurements, now) {
      const nowMs = parseTimestamp(now);
      if (nowMs === null) throw new TypeError('now must be an RFC 3339 timestamp');

      // Measurements can come long after they were made. The time that has passed on
      // board is then that of the latest one, and not `now`.
      let passed: number | null = null;
      const events: { targets: Target[]; value: Value; ts: number }[] = [];
      for (const measurement of measurements) {
        const targets = signals.get(signalId(measurement));
        if (!targets && !hasTimed) continue;
        const ts = parseTimestamp(measurement.ts);
        if (ts === null || ts > nowMs + MAX_AHEAD_MS) continue;
        passed = Math.max(passed ?? ts, ts);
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
      if (measurements.length === 0) {
        horizon = { timed: latest(nowMs, horizon?.timed), delays: latest(nowMs, horizon?.delays) };
      } else if (hasTimed && passed !== null) {
        horizon = { timed: latest(passed, horizon?.timed), delays: horizon?.delays ?? null };
      }
      // All of it is calculated again from what has been measured, so it makes no
      // difference what was assumed before.
      for (const [node, { results }] of project(order, horizon, calendar)) {
        for (const result of takeNew(node.state, results)) {
          const { at, change } = toChange(node, result);
          changes.push({ at, change: { ...change, projected: true } });
        }
      }

      return changes.sort((a, b) => a.at - b.at).map(({ change }) => change);
    },

    current() {
      const projections = project(order, horizon, calendar);
      return [...nodes].map(([id, node]) => {
        const { definition, state } = node;
        const projection = projections.get(node);
        const { value, changedAt } = projection ?? state;
        const explanation = projection
          ? projection.explanation
          : explain(node, inputValues(definition, state), state.memory);
        return {
          id,
          value,
          ts: changedAt === null ? null : formatTimestamp(changedAt),
          ...(explanation && { explanation }),
          ...(changedAt !== state.changedAt && { projected: true }),
        };
      });
    },

    getState: () =>
      copy({
        version: 1,
        ...(horizon && { horizon }),
        computed: Object.fromEntries([...nodes].map(([id, { state }]) => [id, state])),
      }),
  };
}

const latest = (ts: number, other: number | null | undefined) => Math.max(ts, other ?? ts);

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

  if (queue.length > 1) queue.sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < queue.length;) {
    const { ts } = queue[i]!;
    // Only needed for a change that waits, which is in the memory, or was assumed.
    const before =
      kind.explain && (state.memory !== null || state.projected)
        ? inputValues(definition, state)
        : null;
    for (; i < queue.length && queue[i]!.ts === ts; i++) {
      const { key, value } = queue[i]!;
      state.inputs[key] = { value, ts };
    }
    // Inputs can be behind each other, but time never goes backwards.
    const clock = Math.max(ts, state.clock ?? ts);
    state.clock = clock;

    const samples = takeUntil(state, clock);
    const inputs = inputValues(definition, state);
    const context = { calendar, projected: false, samples };
    const step = kind.step(definition, state, inputs, clock, context);
    state.memory = step.memory;
    const explainAt = (at: number, held?: boolean) =>
      explain(node, before && (held || at < clock) ? before : inputs, step.memory);

    const give = (at: number, value: Value, explanation: Explanation | undefined) =>
      changes.push(toChange(node, { ts: at, value, previous: state.value, explanation }));
    // The times where a change was assumed get their final value, also when there
    // turns out to be no change.
    let sample = 0;
    const giveSamples = (until: number) => {
      for (; sample < samples.length && samples[sample]! < until; sample++) {
        give(samples[sample]!, state.value, explainAt(samples[sample]!));
      }
    };
    let passedAt: number | null = null;
    for (const { value, ts: at, held, explanation = explainAt(at, held) } of step.changes) {
      giveSamples(at);
      if (samples[sample] === at) sample++;
      give(at, value, explanation);
      if (value === state.value) continue;
      state.value = value;
      state.changedAt = at;
      pass(value, at);
      passedAt = at;
    }
    giveSamples(Infinity);
    // An unchanged value is passed on too: to the dependents it is a new
    // measurement, which a minimum duration needs in order to pass.
    if (passedAt !== clock) pass(state.value, clock);
  }
  queue.length = 0;
}

const explain = ({ definition, kind }: Node, inputs: Inputs, memory: Json) =>
  kind.explain?.(definition, inputs, memory);

const toChange = (
  { definition: { id } }: Node,
  { ts, value, previous, explanation }: Result,
): TimedChange => ({
  at: ts,
  change: { id, value, ts: formatTimestamp(ts), previous, ...(explanation && { explanation }) },
});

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

/** JSON with sorted keys: a database may return the same object in another order. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
}
