// 每个作用域只保留一份待办。合并的调用方一起等待最后一次刷新完成，包括失败。
export function createCoalescedBroadcast<Key, Input>(
	limit: number,
	build: (key: Key, input: Input) => Promise<void>,
	merge: (previous: Input, latest: Input) => Input = (_, latest) => latest,
) {
	type Pending = { input: Input } & { promise: Promise<void>; resolve: () => void; reject: (reason: unknown) => void };
	const scopes = new Map<Key, { active: number; pending?: Pending }>();
	return function request(key: Key, input: Input): Promise<void> {
		const scope = scopes.get(key) ?? { active: 0 };
		scopes.set(key, scope);
		if (scope.active >= limit) {
			if (scope.pending) {
				scope.pending.input = merge(scope.pending.input, input);
			} else {
				let resolve!: () => void;
				let reject!: (reason: unknown) => void;
				const promise = new Promise<void>((onSuccess, onError) => {
					resolve = onSuccess;
					reject = onError;
				});
				scope.pending = { input, promise, resolve, reject };
			}
			return scope.pending.promise;
		}
		scope.active++;
		return build(key, input).finally(() => {
			scope.active--;
			const pending = scope.pending;
			if (pending) {
				scope.pending = undefined;
				void request(key, pending.input).then(pending.resolve, pending.reject);
			} else if (scope.active === 0) {
				scopes.delete(key);
			}
		});
	};
}
