import { VellumError, type Vellum, type VellumOptions } from "./types.js";

export * from "./types.js";

export async function openVellum(_options: VellumOptions): Promise<Vellum> {
  throw new VellumError("INVALID_INPUT", "Vellum core implementation is not wired yet (E2E harness baseline stub)");
}
