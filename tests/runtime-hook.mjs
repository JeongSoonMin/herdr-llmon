// Module-customization hook: maps the runtime-only specifiers ("herdr",
// "gpui-kit", "gpui-base") to a local stub so mod modules can be imported
// under plain Node for unit tests. Test files call register() before importing.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
    return { url: new URL("./runtime-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}