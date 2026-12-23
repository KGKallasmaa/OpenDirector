export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') {
    return { url: process.env.FAKE_ELECTRON_MODULE, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
