interface Versioned {
	version: number
}

type NextVersion<
	N extends number,
	Count extends unknown[] = [],
> = Count['length'] extends N
	? [...Count, unknown]['length']
	: NextVersion<N, [...Count, unknown]>

type TransitionTable<
	State extends Versioned,
	Target extends State['version'],
	Async extends boolean,
> = {
	[Version in Exclude<State['version'], Target>]: (
		state: Extract<State, { version: Version }>,
	) => Async extends true
		? | Extract<State, { version: NextVersion<Version> }>
			| Promise<Extract<State, { version: NextVersion<Version> }>>
		: Extract<State, { version: NextVersion<Version> }>
}

type Transition<State extends Versioned> = (
	state: State,
) => State | Promise<State>

export function runMigration<
	State extends Versioned,
	Target extends State['version'],
>(
	start: State,
	target: Target,
	steps: TransitionTable<State, Target, false>,
): Extract<State, { version: Target }>

export function runMigration<
	State extends Versioned,
	Target extends State['version'],
>(
	start: State,
	target: Target,
	steps: TransitionTable<State, Target, true>,
):
	| Extract<State, { version: Target }>
	| Promise<Extract<State, { version: Target }>>

/** A transition returns only after its destination state is ready to use. */
export function runMigration<State extends Versioned>(
	start: State,
	target: number,
	steps: Readonly<Partial<Record<number, Transition<State>>>>,
): State | Promise<State> {
	function advance(state: State): State | Promise<State> {
		if (
			!Number.isSafeInteger(state.version) ||
			state.version < 0 ||
			state.version > target
		) {
			throw new Error(
				`Unsupported migration version ${state.version} for target ${target}`,
			)
		}
		while (state.version < target) {
			const version = state.version
			const step = steps[version]
			if (!step) throw new Error(`Missing migration from version ${version}`)
			const result = step(state)
			if (result instanceof Promise) {
				return result.then((next) => advance(checkNextVersion(version, next)))
			}
			state = checkNextVersion(version, result)
		}
		return state
	}
	return advance(start)
}

function checkNextVersion<State extends Versioned>(
	version: number,
	next: State,
): State {
	if (next.version !== version + 1) {
		throw new Error(
			`Migration from version ${version} returned version ${next.version}`,
		)
	}
	return next
}
