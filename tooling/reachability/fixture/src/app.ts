import { greet } from './greet.ts';

export class App {
  run(names: readonly string[]): string[] {
    return names.map((name) => greet(name));
  }
}
