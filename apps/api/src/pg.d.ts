declare module "pg" {
  export class Pool {
    constructor(config?: object);
    query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
    end(): Promise<void>;
  }
}
