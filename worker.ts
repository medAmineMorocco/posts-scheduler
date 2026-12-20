import { buildWorktreeWisePrompt } from "./src/lib/worktreewisePrompt.js";
import { formatPostText, parsePostsResponse } from "./src/lib/gemini.js";

interface Env {
    NOTION_API_KEY: string;
    NOTION_DATABASE_ID: string;
    BUFFER_API_KEY_1: string;
    BUFFER_PROFILE_1: string;
    BUFFER_API_KEY_2: string;
    BUFFER_PROFILE_2: string;
    GEMINI_API_KEY: string;
    GEMINI_MODEL?: string;
    WORKER_TRIGGER_TOKEN: string;
}

interface ReadyPost { id: string; text: string; publishAt: string; mediaUrl: string | null; }
interface GeneratedPost { text: string; mediaUrl?: string | null; }

const NOTION_VERSION = "2022-06-28";
const GENERATION_BATCH_SIZE = 14;
const TARGET_POST_COUNT = 140;

function requireEnv(env: Env, name: keyof Env): string {
    const value = env[name];
    if (!value || typeof value !== "string") throw new Error(`Missing Cloudflare Worker secret: ${name}`);
    return value;
}

function notionHeaders(env: Env): HeadersInit {
    return { Authorization: `Bearer ${requireEnv(env, "NOTION_API_KEY")}`, "Content-Type": "application/json", "Notion-Version": NOTION_VERSION };
}

async function notionRequest<T>(env: Env, path: string, init: RequestInit): Promise<T> {
    const response = await fetch(`https://api.notion.com/v1${path}`, { ...init, headers: { ...notionHeaders(env), ...(init.headers || {}) } });
    const body = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(`Notion API error (${response.status}): ${body?.message || response.statusText}`);
    return body as T;
}

const richText = (value: string) => [{ type: "text", text: { content: value } }];

async function getReadyPosts(env: Env): Promise<ReadyPost[]> {
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const result = await notionRequest<any>(env, `/databases/${requireEnv(env, "NOTION_DATABASE_ID")}/query`, {
        method: "POST", body: JSON.stringify({ filter: { and: [
            { property: "Status", select: { equals: "Ready" } },
            { property: "Publish At", date: { on_or_after: startOfToday.toISOString() } },
        ] }, sorts: [{ property: "order", direction: "ascending" }], page_size: 20 }),
    });
    return result.results.map((page: any) => ({
        id: page.id, text: page.properties.Post.rich_text.map((item: any) => item.plain_text).join(""),
        publishAt: page.properties["Publish At"].date.start, mediaUrl: page.properties["Media URL"]?.url || null,
    }));
}

async function getReadyPostsSize(env: Env): Promise<number> {
    const result = await notionRequest<any>(env, `/databases/${requireEnv(env, "NOTION_DATABASE_ID")}/query`, {
        method: "POST", body: JSON.stringify({ filter: { property: "Status", select: { equals: "Ready" } }, page_size: 1 }),
    });
    return result.results.length;
}

async function markScheduled(env: Env, pageId: string, bufferId: string): Promise<void> {
    await notionRequest(env, `/pages/${pageId}`, { method: "PATCH", body: JSON.stringify({ properties: {
        Status: { select: { name: "Scheduled" } }, "Buffer ID": { rich_text: richText(bufferId) },
    } }) });
}

async function insertPost(env: Env, post: GeneratedPost, publishAt: string, order: number): Promise<void> {
    const properties: Record<string, unknown> = {
        Post: { rich_text: richText(post.text) }, "Publish At": { date: { start: publishAt } },
        order: { number: order }, Status: { select: { name: "Ready" } },
    };
    if (post.mediaUrl) properties["Media URL"] = { url: post.mediaUrl };
    await notionRequest(env, "/pages", { method: "POST", body: JSON.stringify({ parent: { database_id: requireEnv(env, "NOTION_DATABASE_ID") }, properties }) });
}

async function schedulePost(text: string, scheduledAt: string, apiKey: string, channelId: string, mediaUrl: string | null): Promise<string> {
    const input: Record<string, unknown> = { text, channelId, schedulingType: "automatic", mode: "customScheduled", dueAt: scheduledAt };
    if (mediaUrl) input.assets = [{ image: { url: mediaUrl } }];
    const response = await fetch("https://api.buffer.com/graphql", {
        method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: `mutation CreatePost($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`, variables: { input } }),
    });
    const result = await response.json().catch(() => null) as any;
    if (!response.ok || result?.errors) throw new Error(`Buffer API error (${response.status})`);
    if (!result?.data?.createPost?.post) throw new Error(result?.data?.createPost?.message || "Buffer post creation failed");
    return result.data.createPost.post.id;
}

async function generateWithGemini(env: Env, prompt: string): Promise<string> {
    const model = env.GEMINI_MODEL || "gemini-3.8-flash";
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(requireEnv(env, "GEMINI_API_KEY"))}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { thinkingConfig: { thinkingLevel: "low" } } }),
    });
    const json = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(`Gemini API error (${response.status}): ${json?.error?.message || response.statusText}`);
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error(`Empty response from Gemini: ${JSON.stringify(json)}`);
    return text;
}

async function generatePosts(env: Env): Promise<number> {
    const generated: GeneratedPost[] = [];
    while (generated.length < TARGET_POST_COUNT) {
        const count = Math.min(GENERATION_BATCH_SIZE, TARGET_POST_COUNT - generated.length);
        const prompt = buildWorktreeWisePrompt(generated.slice(-20).map((post) => post.text), count);
        const posts = parsePostsResponse(await generateWithGemini(env, prompt));
        if (!posts.length) throw new Error("Gemini returned no posts");
        generated.push(...posts.slice(0, count));
        console.log("[worker.generate] progress", { generated: generated.length, target: TARGET_POST_COUNT });
    }
    const startDate = new Date(); startDate.setUTCHours(0, 0, 0, 0); startDate.setUTCDate(startDate.getUTCDate() + 1);
    const timeSlots = ["06:00", "08:00", "10:00", "12:00", "14:00", "16:00", "18:00", "20:00", "22:00", "23:00", "05:00", "07:00", "09:00", "11:00", "13:00", "15:00", "17:00", "19:00", "21:00", "23:00"];
    for (let index = 0; index < generated.length; index++) {
        const date = new Date(startDate); date.setUTCDate(date.getUTCDate() + Math.floor(index / 20));
        const [hours, minutes] = timeSlots[index % timeSlots.length].split(":").map(Number); date.setUTCHours(hours, minutes, 0, 0);
        await insertPost(env, generated[index], date.toISOString(), index + 1);
    }
    return generated.length;
}

async function runSchedule(env: Env): Promise<{ scheduled: number; generated: number }> {
    const posts = await getReadyPosts(env); let scheduled = 0;
    const accounts = [
        { posts: posts.slice(0, 10), key: env.BUFFER_API_KEY_1, profile: env.BUFFER_PROFILE_1 },
        { posts: posts.slice(10, 20), key: env.BUFFER_API_KEY_2, profile: env.BUFFER_PROFILE_2 },
    ];
    for (const account of accounts) for (const post of account.posts) {
        const mediaUrl = post.mediaUrl?.replace("https://worktreewise.com/images/worktreewise/", "https://worktreewise.com/images/v1.2.0/").replace("https://worktreewise.com/images/v1.1.0/", "https://worktreewise.com/images/v1.2.0/") || null;
        const bufferId = await schedulePost(formatPostText(post.text), post.publishAt, account.key, account.profile, mediaUrl);
        await markScheduled(env, post.id, bufferId); scheduled++;
    }
    const generated = await getReadyPostsSize(env) === 0 ? await generatePosts(env) : 0;
    return { scheduled, generated };
}

function authorized(request: Request, env: Env): boolean { return request.headers.get("Authorization") === `Bearer ${requireEnv(env, "WORKER_TRIGGER_TOKEN")}`; }

export default {
    async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
        ctx.waitUntil(runSchedule(env).then((result) => console.log("[worker.scheduled] completed", result)));
    },
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/") return Response.json({ ok: true, service: "worktreewise-posts-scheduler" });
        if (request.method !== "POST" || !authorized(request, env)) return new Response("Unauthorized", { status: 401 });
        try {
            if (url.pathname === "/run") return Response.json(await runSchedule(env));
            if (url.pathname === "/generate") return Response.json({ generated: await generatePosts(env) });
            return new Response("Not found", { status: 404 });
        } catch (error) {
            console.error("[worker.fetch] failed", error);
            return Response.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
        }
    },
};
