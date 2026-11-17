/** A refusal whose message is safe to show the user as-is. */
export class Denied extends Error {
  override name = 'Denied';
}

export function deny(message: string): never {
  throw new Denied(message);
}
