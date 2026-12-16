import * as fs from "fs";
import * as yaml from "yamljs";
import { Cluster, Config, User } from "./types/config";
import { AxiosRequestConfig } from "axios";
import * as https from "https";
import { AgentOptions } from "https";
import { SecureClientSessionOptions } from "http2";
import * as http2 from "http2";

const debug = require("debug")("kubernetes:config");

const tokenFileRereadIntervalMs = 60_000;

class TokenFile {
    private token?: string;
    private nextReadAtMs = 0;

    public constructor(private readonly path: string) {}

    public read(): void {
        this.nextReadAtMs = performance.now() + tokenFileRereadIntervalMs;

        const token = fs.readFileSync(this.path, "utf-8").trim();
        if (token === "") {
            throw new Error(`token file ${this.path} is empty`);
        }

        this.token = token;
    }

    public getOrRefreshToken(): string | undefined {
        if (performance.now() >= this.nextReadAtMs) {
            try {
                this.read();
            } catch (err) {
                debug("could not read token file %o: %s", this.path, (err as Error).message);
            }
        }

        return this.token;
    }
}

export interface IKubernetesClientConfig {
    apiServerURL: string;
    namespace: string;

    mapAxiosOptions<T extends AxiosRequestConfig = AxiosRequestConfig>(opts: T): T;
    mapNativeOptions<T extends SecureClientSessionOptions = SecureClientSessionOptions>(opts: T): T;
    mapHeaders(headers: Record<string, string>): Record<string, string>;
}

export class GenericClientConfig implements IKubernetesClientConfig {
    public apiServerURL: string;
    public namespace: string;
    private readonly cluster: Cluster;
    private readonly user: User;
    private readonly tokenFile?: TokenFile;

    public constructor(kubeconfig: Config) {
        const context = kubeconfig.contexts.find((c) => c.name === kubeconfig["current-context"])!;
        this.cluster = kubeconfig.clusters.find((c) => c.name === context.context.cluster)!;
        this.user = kubeconfig.users.find((c) => c.name === context.context.user)!;

        this.apiServerURL = this.cluster.cluster.server.replace(/\/$/, "");
        this.namespace = context.context.namespace || "default";

        const { token, tokenFile } = this.user.user;
        if (tokenFile) {
            this.tokenFile = new TokenFile(tokenFile);
            if (token) {
                this.tokenFile.getOrRefreshToken();
            } else {
                this.tokenFile.read();
            }
        }
    }

    /**
     * A non-empty token read from tokenFile takes precedence over token; token is only used until such a token has
     * been read (kubeconfig AuthInfo.tokenFile).
     */
    private bearerToken(): string | undefined {
        return this.tokenFile?.getOrRefreshToken() ?? this.user.user.token;
    }

    private getHTTPSAgentOptions(): AgentOptions {
        const { cluster, user } = this;

        const httpsOpts: AgentOptions = {};

        const ca = cluster.cluster["certificate-authority-data"];
        if (ca) {
            httpsOpts.ca = Buffer.from(ca, "base64");
        }

        const caFile = cluster.cluster["certificate-authority"];
        if (caFile) {
            httpsOpts.ca = fs.readFileSync(caFile);
        }

        const clientCert = user.user["client-certificate-data"];
        if (clientCert) {
            httpsOpts.cert = Buffer.from(clientCert, "base64");
        }

        const clientCertFile = user.user["client-certificate"];
        if (clientCertFile) {
            httpsOpts.cert = fs.readFileSync(clientCertFile);
        }

        const clientKey = user.user["client-key-data"];
        if (clientKey) {
            httpsOpts.key = Buffer.from(clientKey, "base64");
        }

        const clientKeyFile = user.user["client-key"];
        if (clientKeyFile) {
            httpsOpts.key = fs.readFileSync(clientKeyFile);
        }

        return httpsOpts;
    }

    public mapNativeOptions<T extends SecureClientSessionOptions = SecureClientSessionOptions>(opts: T): T {
        const agentOpts = this.getHTTPSAgentOptions();

        return {
            ...structuredClone(opts),
            ca: agentOpts.ca,
            cert: agentOpts.cert,
            key: agentOpts.key,
        };
    }

    public mapHeaders(headers: Record<string, string>): Record<string, string> {
        const { username, password } = this.user.user;

        const out = { ...headers };

        const token = this.bearerToken();
        if (token) {
            out[http2.constants.HTTP2_HEADER_AUTHORIZATION] = "Bearer " + token;
        }

        if (username && password) {
            out[http2.constants.HTTP2_HEADER_AUTHORIZATION] =
                "Basic " + Buffer.from(username + ":" + password).toString("base64");
        }

        return out;
    }

    public mapAxiosOptions<T extends AxiosRequestConfig = AxiosRequestConfig>(opts: T): T {
        const { username, password } = this.user.user;

        if (!opts.headers) {
            opts.headers = {};
        }

        if (username && password) {
            opts.auth = { username, password };
        }

        const headers = this.mapHeaders({});
        for (const key of Object.keys(headers)) {
            opts.headers[key] = headers[key];
        }

        opts.httpsAgent = new https.Agent(this.getHTTPSAgentOptions());

        return opts;
    }
}

export class FileBasedConfig extends GenericClientConfig {
    public constructor(kubeconfigFile: string) {
        // const contents = fs.readFileSync(kubeconfigFile, "utf-8");
        const kubeconfig = yaml.load(kubeconfigFile);

        super(kubeconfig);
    }
}

export class InClusterConfig extends GenericClientConfig {
    public constructor(namespace?: string) {
        const kubeconfig: Config = {
            apiVersion: "v1",
            clusters: [
                {
                    name: "local",
                    cluster: {
                        "certificate-authority": "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
                        server: "https://kubernetes.default",
                    },
                },
            ],
            users: [
                {
                    name: "serviceaccount",
                    user: {
                        tokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
                    },
                },
            ],
            contexts: [
                {
                    name: "local",
                    context: { cluster: "local", user: "serviceaccount", namespace: namespace || "default" },
                },
            ],
            "current-context": "local",
        };

        super(kubeconfig);
    }
}
