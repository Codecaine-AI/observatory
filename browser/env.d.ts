/** Vite's `import.meta.glob`, the one Vite client API browser/main.ts uses (vite/client would retype process.env for the whole program). */
interface ImportMeta {
  glob<Module>(pattern: string): Record<string, () => Promise<Module>>;
}
