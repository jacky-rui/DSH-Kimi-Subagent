// 测试替身：插件只在模块初始化时构造 schema，链条方法全部返回自身即可。
const chain = () => {
  const self = {};
  for (const key of ['min', 'max', 'default', 'required', 'description', 'role', 'step', 'volatile', 'hidden', 'deprecated']) {
    self[key] = () => self;
  }
  return self;
};

const z = {
  string: () => chain(),
  number: () => chain(),
  boolean: () => chain(),
  any: () => chain(),
  array: () => chain(),
  dict: () => chain(),
  union: () => chain(),
  object: () => chain(),
};

export default z;
