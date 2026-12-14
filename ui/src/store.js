// 页面状态：浅合并 + 订阅。视图根据自己的需要挑字段更新，不整页重绘
export function createStore(initial) {
  let state = initial;
  const subs = new Set();
  return {
    get: () => state,
    set(patch) {
      state = Object.assign({}, state, patch);
      for (const fn of subs) fn(state, patch);
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}
