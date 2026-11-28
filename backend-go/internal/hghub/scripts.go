package hghub

// 注入到插件侧的引导脚本。
//
// 两个脚本都以「不做任何业务判断」为原则：只负责调用工厂、定位能力方法、把
// 结果或错误打包回 Go。错误码原样透传，界面据此决定提示文案（例如
// CONTENT_LOCKED 该提示「需要会员」，UNSUPPORTED 该提示「该源不支持此操作」）。

// invokeScript 调用一个能力方法并回报结果。
//
// 注意 JSON.stringify 单独 try：插件返回循环引用时，报「无法序列化」比整个
// 调用变成未捕获异常更好排查。
const invokeScript = `
(async () => {
  const fail = (code, message) => __hppDone(JSON.stringify({
    ok: false,
    code: code || "INTERNAL",
    message: String(message === undefined ? "" : message),
  }));
  try {
    if (!__hpp || typeof __hpp.default !== "function") {
      return fail("INVALID_ARGUMENT", "插件没有导出默认工厂函数");
    }
    let plugin;
    try {
      plugin = __hpp.default(__hg);
    } catch (e) {
      return fail((e && e.code) || "INTERNAL", (e && e.message) || String(e));
    }
    if (!plugin || typeof plugin !== "object") {
      return fail("INVALID_ARGUMENT", "工厂函数没有返回插件对象");
    }
    const ns = plugin[__hppTarget.namespace];
    if (!ns || typeof ns[__hppTarget.method] !== "function") {
      return fail("UNSUPPORTED", "插件未实现 " + __hppTarget.namespace + "." + __hppTarget.method);
    }
    let out;
    try {
      out = await ns[__hppTarget.method](__hppParams, __hppCtx);
    } catch (e) {
      return fail((e && e.code) || "UPSTREAM_ERROR", (e && e.message) || String(e));
    }
    let text;
    try {
      text = JSON.stringify({ ok: true, value: out === undefined ? null : out });
    } catch (e) {
      return fail("INTERNAL", "插件返回值无法序列化：" + String(e));
    }
    __hppDone(text);
  } catch (e) {
    fail("INTERNAL", (e && e.message) || String(e));
  }
})();
`

// describeScript 枚举插件实现了哪些能力（导入时校验用）。
const describeScript = `
(() => {
  try {
    if (!__hpp || typeof __hpp.default !== "function") {
      __hppDone(JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", message: "插件没有导出默认工厂函数" }));
      return;
    }
    let plugin;
    try {
      plugin = __hpp.default(__hg);
    } catch (e) {
      __hppDone(JSON.stringify({
        ok: false,
        code: (e && e.code) || "INTERNAL",
        message: (e && e.message) || String(e),
      }));
      return;
    }
    if (!plugin || typeof plugin !== "object") {
      __hppDone(JSON.stringify({ ok: false, code: "INVALID_ARGUMENT", message: "工厂函数没有返回插件对象" }));
      return;
    }
    const out = {};
    for (const key of Object.keys(plugin)) {
      const ns = plugin[key];
      if (!ns || typeof ns !== "object") continue;
      const methods = [];
      for (const name of Object.keys(ns)) {
        if (typeof ns[name] === "function") methods.push(name);
      }
      if (methods.length > 0) out[key] = methods;
    }
    __hppDone(JSON.stringify({ ok: true, value: out }));
  } catch (e) {
    __hppDone(JSON.stringify({
      ok: false,
      code: (e && e.code) || "INTERNAL",
      message: (e && e.message) || String(e),
    }));
  }
})();
`
