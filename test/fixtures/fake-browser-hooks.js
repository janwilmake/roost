// Swaps the browser adapter's AppleScript module for the fake.
export async function resolve(specifier, context, next) {
  if (specifier === './browser-app.js' && context.parentURL?.endsWith('/src/adapters/browser.js')) {
    return { url: new URL('./browser-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
