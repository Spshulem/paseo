import { request } from "node:http";
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const credentialSchema = z.object({
  auth_index: z.string().min(1),
  provider: z.string(),
  name: z.string(),
  disabled: z.boolean().default(false),
  unavailable: z.boolean().default(false),
  success: z.number().nonnegative().optional(),
  failed: z.number().nonnegative().optional(),
  id_token: z.object({ chatgpt_account_id: z.string().optional() }).optional(),
});
export type Credential = z.infer<typeof credentialSchema>;
export type Endpoint = "claudeProfile" | "claudeUsage" | "codexUsage";
const endpoints: Record<Endpoint, string> = {
  claudeProfile: "https://api.anthropic.com/api/oauth/profile",
  claudeUsage: "https://api.anthropic.com/api/oauth/usage",
  codexUsage: "https://chatgpt.com/backend-api/wham/usage",
};
export interface ManagementApi {
  credentials(): Promise<Credential[]>;
  upstream(credential: Credential, endpoint: Endpoint): Promise<unknown>;
}

/** Never return management responses or upstream errors verbatim: they can contain credentials. */
export class Management implements ManagementApi {
  constructor(
    private baseUrl: string,
    private credentialPath: string,
  ) {}
  private async call(path: string, body?: unknown): Promise<unknown> {
    const { management_key: key } = z
      .object({ management_key: z.string().min(1) })
      .parse(JSON.parse(await readFile(this.credentialPath, "utf8")));
    const url = new URL(`/v8/management${path}`, this.baseUrl);
    if (url.protocol !== "http:" || url.username || url.password)
      throw new Error("Management requires a local HTTP endpoint");
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 5_000);
    return new Promise<unknown>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        url,
        {
          method: payload === undefined ? "GET" : "POST",
          // Management stays loopback-only even when the proxy binds its Tailscale address.
          localAddress: "127.0.0.1",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 2_000_000) {
              req.destroy();
              reject(new Error("Management response too large"));
            } else chunks.push(chunk);
          });
          res.on("error", () => reject(new Error("Management response interrupted")));
          res.on("end", () => {
            if (res.statusCode !== 200) {
              reject(new Error(`Management HTTP ${res.statusCode}`));
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new Error("Invalid management response"));
            }
          });
        },
      );
      req.on("error", () => reject(new Error("Load balancer unavailable or timed out")));
      req.end(payload);
    }).finally(() => clearTimeout(deadline));
  }
  async credentials(): Promise<Credential[]> {
    return z
      .object({ files: z.array(credentialSchema).max(100) })
      .parse(await this.call("/credentials")).files;
  }
  async upstream(credential: Credential, endpoint: Endpoint): Promise<unknown> {
    const header: Record<string, string> = {
      Authorization: "Bearer $TOKEN$",
      Accept: "application/json",
    };
    if (endpoint.startsWith("claude")) header["anthropic-beta"] = "oauth-2025-04-20";
    else {
      header["User-Agent"] = "Mozilla/5.0";
      if (credential.id_token?.chatgpt_account_id)
        header["ChatGPT-Account-Id"] = credential.id_token.chatgpt_account_id;
    }
    const result = z.object({ status_code: z.number(), body: z.string() }).parse(
      await this.call("/requests/api-call", {
        auth_index: credential.auth_index,
        method: "GET",
        url: endpoints[endpoint],
        header,
      }),
    );
    if (result.status_code !== 200) throw new Error(`Quota service HTTP ${result.status_code}`);
    try {
      return JSON.parse(result.body);
    } catch {
      throw new Error("Invalid quota response");
    }
  }
}
