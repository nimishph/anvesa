/** A greeting for `name`. */
export function greet(name: string): string {
  return `hello, ${shout(name)}`;
}

export function shout(text: string): string {
  return text.toUpperCase();
}
