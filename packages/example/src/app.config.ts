process.env.JWT_SECRET = "test";
process.env.SESSION_SECRET = "SESSION_SECRET";

import path from "node:path";
import fs from "node:fs";

import config, { listen } from "@colyseus/tools";
import { createEndpoint, createRouter, defineRoom, matchMaker } from "@colyseus/core";
import { playground } from "@colyseus/playground";
import { monitor } from "@colyseus/monitor";
import { monitorGuard } from "./monitorGuard.ts";
import { auth } from "@colyseus/auth";
import { z } from "zod";
import { exposeServerToTraefik } from "@colyseus/traefik";

import { RedisPresence } from "@colyseus/redis-presence";
import { RedisDriver } from "@colyseus/redis-driver";
import { PostgresDriver } from "@colyseus/drizzle-driver";

// import { Client } from "@colyseus/sdk";
// const client = new Client<typeof server>("ws://localhost:2567");

import { MyRoom } from "./MyRoom.ts";
// Fort Conquerors' live arena: matchmaking by fort power, and one relay room
// per match (created by the queue — never joined by matchmaking).
import { ArenaQueueRoom } from "./ArenaQueueRoom.ts";
import { ArenaMatchRoom } from "./ArenaMatchRoom.ts";
import { mountSocial, mountPush, mountReminders } from "./social/routes.ts";
import { Reminders } from "./social/Reminders.ts";
import { FriendPush, FcmSender, MemorySender } from "./social/Push.ts";
import { adminMessaging } from "./firebaseAdmin.ts";
import { mountBackup, backupFromEnv } from "./backup/routes.ts";
import { mountAccount, accountsFromEnv } from "./account/routes.ts";
import { mountReferral, referralsFromEnv } from "./referral/routes.ts";
import { socialStoreFromEnv, MemoryStore } from "./social/SocialStore.ts";
// friends' presence (online / in battle) and live friend-request updates
import { SocialRoom, PresenceHub, setRoomSocial, setRoomPush } from "./social/SocialRoom.ts";

/* Fort Conquerors' friends (src/social, POST /social/*): kept in the game's
 * Firebase database when FIREBASE_SERVICE_ACCOUNT + FIREBASE_DATABASE_URL
 * are set, else in memory (lost on restart). Started at load so the first
 * call does not pay for the connection. */
/* Fort Conquerors' save backup (src/backup): mounted with the express app
 * below, and written out in full before the server shuts down. */
let backup: ReturnType<typeof mountBackup> | null = null;

const socialStore = socialStoreFromEnv().then(({ store }) => store, (err) => {
  // socialStoreFromEnv already falls back to memory; this is only a last guard
  // so a rejected promise can never crash the process (and matchmaking with it)
  console.error("[social] store failed:", err);
  return new MemoryStore();
});

auth.oauth.addProvider("discord", {
  key: "799645393566695465",
  secret: "Kjv9bvAa9ZRBe8LBM5ZJ6bJsH0o44HdT",
  scope: ["identify", "email"]
})

// The endpoints below double as fixtures for the SDK client-side type tests
// in `sdk_fullstack_types.ts` — each one exercises a different combination of
// `body` / `query` / `params` (declared vs. undeclared, required vs. optional)
// so the inferred `client.http.*` signatures stay covered.

const index = createEndpoint("/", { method: "GET" }, async (ctx) => {
  return new Response(await fs.promises.readFile(path.join(import.meta.dirname, "index.html"), "utf8"), {
    headers: { "Content-Type": "text/html", },
  });
});

const listThings = createEndpoint("/things", {
  method: "GET",
  metadata: {
    openapi: {
      description: "List all things lorem ipsum dolor sit amet lorem ipsum dolor sit amet lorem ipsum dolor sit amet lorem ipsum dolor sit amet",
      summary: "List all things",
      tags: ["things"],
    }
  }
}, async (ctx) => {
  return { things: [1, 2, 3, 4, 5, 6] };
});

const getThing = createEndpoint("/things/:id", { method: "GET" }, async (ctx) => {
  const id = ctx.params.id;
  return { id, name: `Thing ${id}`, description: "A sample thing", createdAt: new Date().toISOString() };
});

const createThing = createEndpoint("/things", {
  method: "POST",
  body: z.object({
    name: z.string().min(1, "Name is required"),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
  }),
  query: z.object({
    name: z.string().min(1, "Name is required").optional(),
  }),
  metadata: {
    openapi: {
      description: "Create a new thing",
    }
  }
}, async (ctx) => {
  const body = ctx.body;
  return {
    id: Math.floor(Math.random() * 1000),
    ...body,
    createdAt: new Date().toISOString()
  };
});

// Issue #933 reproduction: PUT with only `body` declared (no query, no params)
const setupMe = createEndpoint("/api/v1/players/me", {
  method: "PUT",
  body: z.object({
    username: z.string().min(3),
    race: z.enum(["HUMAN", "ELF", "DWARF"]),
  }),
}, async (ctx) => {
  return { ok: true, ...ctx.body };
});

// PATCH with only `body` declared (no query, no params)
const patchMe = createEndpoint("/api/v1/players/me/profile", {
  method: "PATCH",
  body: z.object({
    bio: z.string().optional(),
    avatar: z.string().url().optional(),
  }),
}, async (ctx) => ({ ok: true, ...ctx.body }));

// DELETE with only `body` declared (no query, no params)
const bulkDelete = createEndpoint("/api/v1/things/bulk-delete", {
  method: "DELETE",
  body: z.object({ ids: z.array(z.string()).min(1) }),
}, async (ctx) => ({ deleted: ctx.body.ids.length }));

// GET with only `query` declared (required)
const searchThings = createEndpoint("/api/v1/search", {
  method: "GET",
  query: z.object({
    q: z.string().min(1),
    limit: z.number().int().optional(),
  }),
}, async (ctx) => ({ q: ctx.query.q, results: [] }));

// GET with only `query` declared, all fields optional
const listArticles = createEndpoint("/api/v1/articles", {
  method: "GET",
  query: z.object({
    page: z.number().int().optional(),
    tag: z.string().optional(),
  }),
}, async (ctx) => ({ articles: [] }));

// Multi-param path: params required, no body, no query
const getPostComment = createEndpoint("/api/v1/posts/:postId/comments/:commentId", {
  method: "GET",
}, async (ctx) => ({ postId: ctx.params.postId, commentId: ctx.params.commentId }));

// Params + required body (common "update nested resource" shape)
const updatePostComment = createEndpoint("/api/v1/posts/:postId/comments/:commentId", {
  method: "PUT",
  body: z.object({ text: z.string().min(1) }),
}, async (ctx) => ({ ...ctx.params, text: ctx.body.text }));

const updateThing = createEndpoint("/things/:id", {
  method: "PUT",
  body: z.object({
    name: z.string(),
    description: z.string(),
    tags: z.array(z.string()),
    isActive: z.boolean().optional(),
  })
}, async (ctx) => {
  const id = ctx.params.id;
  const body = ctx.body;
  return {
    id,
    ...body,
    updatedAt: new Date().toISOString()
  };
});

const patchThing = createEndpoint("/things/:id", {
  method: "PATCH",
  body: z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
    isActive: z.boolean().optional(),
  })
}, async (ctx) => {
  const id = ctx.params.id;
  const body = ctx.body;
  return {
    id,
    message: "Thing partially updated",
    updates: body,
    updatedAt: new Date().toISOString()
  };
});

const deleteThing = createEndpoint("/things/:id", { method: "DELETE" }, async (ctx) => {
  const id = ctx.params.id;
  return { success: true, id, message: `Thing ${id} deleted` };
});

const createUser = createEndpoint("/users", {
  method: "POST",
  body: z.object({
    email: z.email("Invalid email address"),
    username: z.string().min(3, "Username must be at least 3 characters"),
    password: z.string().min(8, "Password must be at least 8 characters"),
    age: z.number().int().min(13, "Must be at least 13 years old").optional(),
    preferences: z.object({
      newsletter: z.boolean(),
      notifications: z.boolean(),
    }).optional(),
  })
}, async (ctx) => {
  const body = ctx.body;
  return {
    id: Math.floor(Math.random() * 10000),
    email: body.email,
    username: body.username,
    age: body.age,
    preferences: body.preferences || { newsletter: false, notifications: true },
    createdAt: new Date().toISOString(),
  };
});

const bulkCreateThings = createEndpoint("/things/bulk", {
  method: "POST",
  body: z.object({
    things: z.array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
      })
    ).min(1, "At least one thing is required"),
  })
}, async (ctx) => {
  const body = ctx.body;
  return {
    created: body.things.map((thing, index) => ({
      id: index + 1,
      ...thing,
      createdAt: new Date().toISOString(),
    })),
    count: body.things.length,
  };
})

const port = Number((process.env.PORT || 2567)) + Number(process.env.NODE_APP_INSTANCE || "0");

export const server = config({
  options: {
    devMode: true,
    // driver: new PostgresDriver(),

    // driver: new RedisDriver(),
    // presence: new RedisPresence(),

    // publicAddress: `localhost/${port}`,
  },

  rooms: {
    my_room: defineRoom(MyRoom).
      filterBy(["progress"]).
      sortBy({ clients: -1 }),
    fc_arena_queue: defineRoom(ArenaQueueRoom),
    fc_arena: defineRoom(ArenaMatchRoom),
    fc_social: defineRoom(SocialRoom),
  },

  routes: createRouter({
    // index,
    listThings,
    getThing,
    createThing,
    setupMe,
    patchMe,
    bulkDelete,
    searchThings,
    listArticles,
    getPostComment,
    updatePostComment,
    updateThing,
    patchThing,
    deleteThing,
    createUser,
    bulkCreateThings,

    /**
     * create multiple dummy rooms
     */
    createDummyRooms: createEndpoint("/create-dummy-rooms", { method: "POST" }, async (ctx) => {
      const count = 300;
      for (let i = 0; i < count; i++) {
        await matchMaker.createRoom("my_room", {});
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // @ts-ignore
      matchMaker.driver.rooms[20].clients = 9;
      // @ts-ignore
      matchMaker.driver.rooms[21].clients = 99;
      // @ts-ignore
      matchMaker.driver.rooms[22].clients = 8;
      // @ts-ignore
      matchMaker.driver.rooms[23].clients = 800;
      // @ts-ignore
      matchMaker.driver.rooms[24].clients = 100;
      // @ts-ignore
      matchMaker.driver.rooms[25].clients = 10;
      // @ts-ignore
      matchMaker.driver.rooms[26].clients = 1;

      return { message: `${count} dummy rooms created` };
    })
  }, {
    onError: (err) => {
      // console.log(err);
    },
    onRequest: (req) => {
      // console.log(req);
    },
    onResponse: (res) => {
      // console.log(res);
    },
  }),

  initializeExpress: (app) => {
    // both password-protected, one login: MONITOR_USERNAME / MONITOR_PASSWORD
    // (src/monitorGuard.ts). The playground is NOT mounted at "/": a guard
    // there would sit in front of every request the game itself makes.
    app.use("/playground", monitorGuard("Colyseus playground"), playground());
    // the arena rooms put who is in them into their metadata
    // (ArenaQueueRoom/ArenaMatchRoom#publish*): shown here as columns
    // the room list (index page): asked for, 2026-12 — a match row shows
    // each player and WHY they were paired (ArenaQueueRoom#matchRule, or the
    // friend room's code and prize); the queue row shows its status
    app.use("/monitor", monitorGuard("Colyseus monitor"), monitor({
      columns: [
        "roomId", "name", { metadata: "status" }, "locked", "elapsedTime",
        { metadata: "playerA" }, { metadata: "playerB" }, { metadata: "matchDetails" },
      ],
    }));
    app.get("/express", (_, res) => res.json({ message: "Hello World" }));
    const social = mountSocial(app, socialStore);
    setRoomSocial(social);
    // a friends change made over HTTP reaches both players' open apps
    social.then((s) => { s.notify = (ids, by) => new PresenceHub(matchMaker.presence).changed(ids, by); });
    // friends' push notifications (src/social/Push.ts): FCM with the admin
    // key when Firebase is reached, else kept in memory and never sent
    const push = Promise.all([socialStore, adminMessaging()]).then(([store, messaging]) => {
      console.log(`[push] ${messaging ? "on (Firebase Cloud Messaging)" : "OFF (no Firebase): nothing is sent"}`);
      return new FriendPush({
        store, sender: messaging ? new FcmSender(messaging) : new MemorySender(),
        online: async (ids) => {
          const st = await new PresenceHub(matchMaker.presence).statuses(ids);
          return new Set(ids.filter((id) => st[id]?.s !== "offline"));
        },
      });
    });
    setRoomPush(push);
    mountPush(app, social, push);
    // reminders to the phone itself (src/social/Reminders.ts): free spins
    // ready, and the welcome-back gift after 3 and 7 days away
    mountReminders(app, push.then((p) => new Reminders({ store: p.store, sender: p.sender })));
    // the save backup (src/backup): phones send it here, this server writes
    // it to Firebase a little later — and all of it before shutting down
    // accounts (src/account): optional Google / Apple sign-in; a signed-in
    // phone's backup is filed under its account
    const backupReady = backupFromEnv();
    const accounts = mountAccount(app, accountsFromEnv(backupReady));
    // a deleted account's friends identities go with it (Accounts#remove)
    void Promise.all([accounts, social]).then(([a, s]) => { a.social = s; }, () => {});
    backup = mountBackup(app, backupReady, accounts);
    // invite and earn (src/referral): signed-in players only
    mountReferral(app, referralsFromEnv(accounts, backupReady));
    app.use(auth.prefix, auth.routes({}));
  },

  initializeGameServer: (gameServer) => {
    // a deploy or restart: every backup still waiting is written BEFORE the
    // rooms are drained (that can take a while), and again after, for
    // anything a phone sent meanwhile
    gameServer.onBeforeShutdown(async () => { await backup?.flushAll(); });
    gameServer.onShutdown(async () => { await backup?.flushAll(); backup?.stop(); });
  },

  beforeListen: async () => {
    // await matchMaker.createRoom("my_room", {});
  }
});

async function main () {
  const gameServer = await listen(server, port);

  // exposeServerToTraefik({
  //   server: gameServer,
  //   mainAddress: "localhost",
  //   provider: "redis"
  // });
}

main();
