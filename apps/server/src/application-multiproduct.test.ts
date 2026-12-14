import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createBazaarServer, type OwnerDatabase } from "./application.js";
import type { Policy } from "@bazaar/contracts";

type PublicProduct = {
  title: string;
  handle: string;
  selectedVariantId: string;
  variants: Array<{ id: string; title: string; available: boolean }>;
  [key: string]: unknown;
};

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

function database(): OwnerDatabase {
  let policy: Policy = { floorPct: 25, askOwner: false, paused: false, updatedAt: "2026-09-19T12:00:00Z" };
  return {
    merchantId: "merchant",
    async loadLatestPolicy() { return { ...policy }; },
    async appendPolicy(next) { policy = { ...next, updatedAt: new Date().toISOString() }; return { ...policy }; },
    async verifyBearerToken() { return { id: "merchant", ownerUserId: "owner", shopDomain: "test.myshopify.com" }; },
    async insertDeal(deal) { return { ...deal, id: "deal", profit: deal.agreedTotal - deal.cost, createdAt: new Date().toISOString() }; },
  };
}

async function start(options: Parameters<typeof createBazaarServer>[0] = {}) {
  const server = await createBazaarServer({ env: {}, ownerDb: database(), ...options });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function products(base: string): Promise<PublicProduct[]> {
  return (await (await fetch(`${base}/api/products`)).json()).items as PublicProduct[];
}

async function chat(base: string, body: Record<string, unknown>) {
  const response = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function productPayload(product: PublicProduct, shopperId: string, message: string, overrides: Record<string, unknown> = {}) {
  return {
    shopperId,
    product,
    productContextSource: "current",
    pageUrl: `/products/${product.handle}`,
    message,
    ...overrides,
  };
}

describe("multi-product shopper API integration", () => {
  it("uses Backboard to distinguish quantity, total, relative discount, and a free bundle item", async () => {
    const analyses = [
      {
        productHint: "Everyday Heavyweight Tee", quantity: 5, amount: 250, priceMode: "total", currency: "CAD",
        items: [{ productHint: "Everyday Heavyweight Tee", quantity: 5, requestedFree: false }],
        reasonTags: ["quantity intent"], confidence: 0.99,
      },
      {
        productHint: "Everyday Heavyweight Tee", quantity: 5, amount: 5, priceMode: "relative_discount", currency: "CAD",
        items: [], reasonTags: [], confidence: 0.99,
      },
      {
        productHint: "Everyday Heavyweight Tee", quantity: 5, amount: 270, priceMode: "total", currency: "CAD",
        items: [
          { productHint: "Everyday Heavyweight Tee", quantity: 5, requestedFree: false },
          { productHint: "Merino Socks", quantity: 1, requestedFree: true },
        ],
        reasonTags: ["quantity intent", "add-on intent"], confidence: 0.99,
      },
    ];
    let analysisIndex = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (String(input).includes("myshopify.com/admin/api")) {
        const query = String(body.query || "");
        if (!query.includes("BazaarProducts")) throw new Error("Unexpected Shopify request");
        return Response.json({ data: { products: { nodes: [
          shopifyProduct("10", "Everyday Heavyweight Tee", "everyday-heavyweight-tee", "T-Shirts", "58.00", "20.00", 20),
          shopifyProduct("11", "Merino Socks", "merino-socks", "Accessories", "18.00", "6.00", 20),
        ] } } });
      }
      if (String(body.system_prompt).includes("PRICE INTENT ANALYST")) {
        return backboardCompleted(JSON.stringify(analyses[analysisIndex++]));
      }
      const content = String(body.content);
      const menu = JSON.parse(content.slice(content.indexOf("MENU: ") + 6)) as Array<{ id: string; total: string }>;
      return backboardCompleted(`OPTION: ${menu[0]!.id}\nI can do ${menu[0]!.total}.`);
    };
    const base = await start({
      env: {
        BACKBOARD_API_KEY: "test",
        BACKBOARD_MEMORY_MODE: "off",
        SHOPIFY_SHOP: "test-shop",
        SHOPIFY_ADMIN_ACCESS_TOKEN: "test-token",
      },
      fetchImpl,
    });
    const tee = (await products(base)).find(product => product.title === "Everyday Heavyweight Tee")!;
    const shopperId = "backboard-price-reader";

    const first = await chat(base, productPayload(tee, shopperId, "Hey if I do 5 Tee can you sell me fot 250?"));
    expect(first.body.card.option.items[0]).toMatchObject({ title: "Everyday Heavyweight Tee", qty: 5 });
    expect(first.body.card.trail[1].amount).toBe(25000);

    const relative = await chat(base, productPayload(tee, shopperId, "Could you make this $5 cheaper?", { negotiationId: first.body.negotiationId }));
    expect(relative.body.card.trail[1].amount).toBe(first.body.card.option.total - 500);

    const bundle = await chat(base, productPayload(tee, shopperId, "can you do 5 Tee with 270 and give me a free Merino socks?", { negotiationId: relative.body.negotiationId }));
    expect(bundle.body.card, JSON.stringify(bundle.body)).toBeDefined();
    expect(bundle.body.card.trail[1].amount).toBe(27000);
    expect(bundle.body.card.option.items).toEqual([
      expect.objectContaining({ title: "Everyday Heavyweight Tee", qty: 5 }),
      expect.objectContaining({ title: "Merino Socks", qty: 1, thrownIn: true }),
    ]);
    expect(bundle.body.card.option.listTotal).toBe(30800);
    expect(analysisIndex).toBe(3);
  });

  it("answers an LLM model question directly without confusing it with a product model", async () => {
    let backboardCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      backboardCalls += 1;
      throw new Error("Backboard should not be called for model identity");
    };
    const base = await start({
      env: { BACKBOARD_API_KEY: "test", BACKBOARD_MODEL_NAME: "gpt-5.6-terra" },
      fetchImpl,
    });
    const pageProduct = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(pageProduct, "model-question", "What LLM model are you using?"));

    expect(response.body.card).toBeUndefined();
    expect(response.body.reply).toContain("gpt-5.6-terra");
    expect(response.body.reply).toContain("Backboard");
    expect(backboardCalls).toBe(0);
  });

  it("answers how much five socks cost without treating five as a dollar offer", async () => {
    const base = await start();
    const pageProduct = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const shopperId = "quantity-price-question";
    const response = await chat(base, productPayload(pageProduct, shopperId, "How much for 5 socks?"));

    expect(response.body.card).toBeUndefined();
    expect(response.body.reply).toContain("5 Merino Socks");
    expect(response.body.reply).toContain("$90");

    const followUp = await chat(base, productPayload(pageProduct, shopperId, "Give me a discount", { negotiationId: response.body.negotiationId }));
    expect(followUp.body.card).toBeUndefined();
    expect(followUp.body.reply).toContain("Merino Socks");
    expect(followUp.body.reply).toContain("$77 total");
  });

  it("sums explicit line prices for a several-product cart", async () => {
    const base = await start();
    const socks = (await products(base)).find(product => product.title === "Merino Socks")!;
    const response = await chat(base, productPayload(
      socks,
      "line-price-cart",
      "How about I do 100 for 5 socks but you give me a Trail Cap for 10 dollars?",
    ));

    expect(response.body.card.option.items).toEqual([
      expect.objectContaining({ title: "Merino Socks", qty: 5 }),
      expect.objectContaining({ title: "Trail Cap", qty: 1 }),
    ]);
    expect(response.body.card.trail[1].amount).toBe(11000);
    expect(response.body.card.option.total).toBe(11000);
  });

  it("keeps a typoed free cap in a five-sock cart and counters on the whole cart", async () => {
    const base = await start();
    const socks = (await products(base)).find(product => product.title === "Merino Socks")!;
    const response = await chat(base, productPayload(
      socks,
      "free-cap-cart",
      "How about I do 100 for 5 socks and you give me a free taril cap?",
    ));

    expect(response.body.card.option.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "Merino Socks", qty: 5 }),
      expect.objectContaining({ title: "Trail Cap", qty: 1 }),
    ]));
    expect(response.body.card.trail[1].amount).toBe(10000);
    expect(response.body.card.option.total).toBeGreaterThan(10000);
    expect(response.body.card.option.total).toBeLessThanOrEqual(11800);
  });

  it("keeps products, variants, quantities, and negotiations separate while switching", async () => {
    const base = await start();
    const catalog = await products(base);
    const trail2 = catalog.find(product => product.title === "Trail Runner 2")!;
    const trail3 = catalog.find(product => product.title === "Trail Runner 3")!;
    const shopperId = "multi-product-shopper";

    const first = await chat(base, productPayload(trail2, shopperId, "Could you do $110?"));
    expect(first.status).toBe(200);
    expect(first.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", qty: 1 });
    expect(first.body.card.negotiationId).toBe(first.body.negotiationId);

    const trail3Offer = await chat(base, productPayload(trail3, shopperId, "Could you do $150?"));
    expect(trail3Offer.body.card.option.items[0].title).toBe("Trail Runner 3");
    expect(trail3Offer.body.negotiationId).not.toBe(first.body.negotiationId);

    const size10 = { ...trail2, selectedVariantId: trail2.variants.find(variant => variant.title === "10")!.id };
    const switchedBack = await chat(base, productPayload(size10, shopperId, "Could you do $120?", { negotiationId: first.body.negotiationId }));
    expect(switchedBack.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", size: "10", qty: 1 });
    expect(switchedBack.body.negotiationId).not.toBe(first.body.negotiationId);

    const quantity = await chat(base, productPayload(size10, shopperId, "Could you do 2 pairs for $260 total?", { negotiationId: switchedBack.body.negotiationId }));
    expect(quantity.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", size: "10", qty: 2 });
    expect(quantity.body.card.option.listTotal).toBe(29800);
    expect(quantity.body.negotiationId).not.toBe(switchedBack.body.negotiationId);
  });

  it("supersedes only the prior offer in the same negotiation and isolates shopper identity", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const shopperId = "offer-owner";
    const first = await chat(base, productPayload(trail2, shopperId, "Could you do $110?"));
    const second = await chat(base, productPayload(trail2, shopperId, "Could you do $115?", { negotiationId: first.body.negotiationId }));
    expect(second.body.negotiationId).toBe(first.body.negotiationId);
    expect(second.body.card.offerId).not.toBe(first.body.card.offerId);

    const old = await fetch(`${base}/api/offers/${first.body.card.offerId}?shopperId=${shopperId}&negotiationId=${first.body.negotiationId}`);
    expect((await old.json()).card.status).toBe("superseded");
    const crossShopper = await fetch(`${base}/api/offers/${second.body.card.offerId}?shopperId=someone-else&negotiationId=${second.body.negotiationId}`);
    expect(crossShopper.status).toBe(404);
  });

  it("resolves a named other product inside chat instead of the page product", async () => {
    const base = await start();
    const catalog = await products(base);
    const pageProduct = catalog.find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(pageProduct, "named-product-shopper", "Could you get Trail Runner 3 in size 10?"));
    expect(response.status).toBe(200);
    expect(response.body.reply).toContain("Trail Runner 3");
    expect(response.body.reply).not.toContain("Trail Runner 2");
    expect(response.body.card).toBeUndefined();
  });

  it("does not carry the prior product quantity into a new product", async () => {
    const base = await start();
    const catalog = await products(base);
    const trail2 = catalog.find(product => product.title === "Trail Runner 2")!;
    const trail3 = catalog.find(product => product.title === "Trail Runner 3")!;
    const shopperId = "quantity-switcher";
    const bulk = await chat(base, productPayload(trail2, shopperId, "Could you do 2 pairs for $260 total?"));
    expect(bulk.body.card.option.items[0].qty).toBe(2);

    const switched = await chat(base, productPayload(trail3, shopperId, "Could you do $169?"));
    expect(switched.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 3", qty: 1 });
  });

  it("parses an explicit word quantity instead of treating every pair phrase as two", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(trail2, "word-quantity-shopper", "Could you do $400 for three pairs?"));
    expect(response.body.card.option.items[0].qty).toBe(3);
  });

  it("resets a socks quantity when the browser switches to the current Trail Runner 2 page", async () => {
    const base = await start();
    const catalog = await products(base);
    const socks = catalog.find(product => product.title === "Merino Socks")!;
    const trail2 = catalog.find(product => product.title === "Trail Runner 2")!;
    const shopperId = "browser-product-switch";
    const socksOffer = await chat(base, productPayload(socks, shopperId, "Could you do 2 pairs for $30 total?"));
    expect(socksOffer.body.card.option.items[0]).toMatchObject({ title: "Merino Socks", qty: 2 });

    const trailOffer = await chat(base, productPayload(trail2, shopperId, "Can you do $120 for these? I can buy today for a trail race."));
    expect(trailOffer.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", qty: 1 });
  });

  it.each([
    ["one pair", 1],
    ["three pairs", 3],
  ])("uses the requested quantity for %s", async (phrase, expectedQuantity) => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(trail2, `word-${expectedQuantity}`, `Could you do $400 for ${phrase}?`));
    expect(response.body.card?.option.items[0]?.qty).toBe(expectedQuantity);
  });

  it("rejects an explicit numeric quantity above the server limit without an offer card", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(trail2, "too-many", "Could you do $100 for 100 pairs?"));
    expect(response.body.card).toBeUndefined();
  });

  it("resolves a text size L/XL to the socks variant", async () => {
    const base = await start();
    const socks = (await products(base)).find(product => product.title === "Merino Socks")!;
    const response = await chat(base, productPayload(socks, "sock-size", "Could you do $15 for size L/XL?"));
    expect(response.body.card?.option.items[0]).toMatchObject({ title: "Merino Socks", size: "L/XL", qty: 1 });
  });

  it("accepts a quantity supplied by the storefront payload", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(trail2, "payload-quantity", "Could you do $260?", { quantity: 2 }));
    expect(response.body.card?.option.items[0]).toMatchObject({ title: "Trail Runner 2", qty: 2 });
  });

  it("keeps product negotiations independently live and supersedes only the same negotiation", async () => {
    const base = await start();
    const catalog = await products(base);
    const trail2 = catalog.find(product => product.title === "Trail Runner 2")!;
    const trail3 = catalog.find(product => product.title === "Trail Runner 3")!;
    const a = await chat(base, productPayload(trail2, "shopper-a", "Could you do $110?"));
    const b = await chat(base, productPayload(trail3, "shopper-b", "Could you do $150?"));
    expect(a.body.card.status).toBe("live");
    expect(b.body.card.status).toBe("live");
    expect(a.body.card.negotiationId).not.toBe(b.body.card.negotiationId);

    const aNext = await chat(base, productPayload(trail2, "shopper-a", "Could you do $115?", { negotiationId: a.body.negotiationId }));
    expect(aNext.body.card.status).toBe("live");
    expect((await (await fetch(`${base}/api/offers/${a.body.card.offerId}?shopperId=shopper-a&negotiationId=${a.body.negotiationId}`)).json()).card.status).toBe("superseded");
    expect((await (await fetch(`${base}/api/offers/${b.body.card.offerId}?shopperId=shopper-b&negotiationId=${b.body.negotiationId}`)).json()).card.status).toBe("live");
  });

  it("keeps full-price new stock available while preserving its real variant", async () => {
    const base = await start();
    const trail3 = (await products(base)).find(product => product.title === "Trail Runner 3")!;
    const response = await chat(base, productPayload(trail3, "new-stock-shopper", "Could you do $169?"));
    expect(response.body.card).toMatchObject({ status: "live", option: { total: 16900, listTotal: 16900 } });
    expect(response.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 3", qty: 1 });
  });

  it("adds an in-stock add-on without exposing owner economics or crossing its safe total", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(trail2, "bundle-shopper", "Could you do $120? I am buying socks too."));
    expect(response.body.card).toBeDefined();
    expect(response.body.card.option.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "Trail Runner 2", qty: 1 }),
      expect.objectContaining({ title: "Merino Socks", qty: 1, thrownIn: true }),
    ]));
    expect(response.body.card.option.total).toBeGreaterThan(7800 + 600);
    expect(response.body.card.option.total).toBeLessThanOrEqual(response.body.card.option.listTotal);
    expect(JSON.stringify(response.body)).not.toMatch(/"(?:cost|floor|profit|ownerRank|facts)"/);
  });

  it("adds explicitly requested socks to an existing negotiation on the final round", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const shopperId = "final-round-bundle-shopper";
    const first = await chat(base, productPayload(trail2, shopperId, "Could you do $110?"));
    const second = await chat(base, productPayload(trail2, shopperId, "Could you do $115?", { negotiationId: first.body.negotiationId }));
    const third = await chat(base, productPayload(trail2, shopperId, "Could you do $120?", { negotiationId: second.body.negotiationId }));
    const fourth = await chat(base, productPayload(trail2, shopperId, "Could you do $150 with one pair of socks as a gift?", { negotiationId: third.body.negotiationId }));

    expect(fourth.body.card.round).toBe(4);
    expect(fourth.body.card.option.items).toEqual([
      expect.objectContaining({ title: "Trail Runner 2", qty: 1 }),
      expect.objectContaining({ title: "Merino Socks", qty: 1, thrownIn: true }),
    ]);
    expect(fourth.body.card.option.listTotal).toBe(16700);
  });

  it("keeps every named product and quantity in a three-product cart", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(
      trail2,
      "three-product-cart",
      "Could you do $500 total for 3 Trail Runner 2, 2 pairs of Merino Socks, and 1 Trail Cap?",
    ));

    expect(response.body.card.option.items).toEqual([
      expect.objectContaining({ title: "Trail Runner 2", qty: 3 }),
      expect.objectContaining({ title: "Merino Socks", qty: 2, thrownIn: true }),
      expect.objectContaining({ title: "Trail Cap", qty: 1, thrownIn: true }),
    ]);
    expect(response.body.card.option.listTotal).toBe(51100);
  });

  it("answers a student discount request honestly and carries the budget reason forward", async () => {
    const base = await start();
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const shopperId = "student-shopper";
    const question = await chat(base, productPayload(trail2, shopperId, "Can I get a student discount please?"));

    expect(question.body.card).toBeUndefined();
    expect(question.body.reply).toContain("do not have a fixed student discount");
    expect(question.body.reply).toContain("budget reason");

    const offer = await chat(base, productPayload(trail2, shopperId, "How about $120?"));
    expect(offer.body.card.badges).toContain("for a tight budget");
  });

  it("names an unavailable requested item and suggests a real available alternative", async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      if (!request.query.includes("BazaarProducts")) throw new Error("Unexpected external request");
      return Response.json({ data: { products: { nodes: [
        shopifyProduct("1", "Trail Runner 2", "trail-runner-2", "Trail Shoes", "149.00", "78.00", 5),
        shopifyProduct("2", "Merino Socks", "merino-socks", "Accessories", "18.00", "6.00", 0),
        shopifyProduct("3", "Trail Cap", "trail-cap", "Accessories", "28.00", "9.00", 5),
      ] } } });
    };
    const base = await start({
      env: { SHOPIFY_SHOP: "test", SHOPIFY_ADMIN_ACCESS_TOKEN: "test" },
      fetchImpl,
    });
    const trail2 = (await products(base)).find(product => product.title === "Trail Runner 2")!;
    const response = await chat(base, productPayload(
      trail2,
      "unavailable-addon-shopper",
      "Could you do $140 for Trail Runner 2 with Merino Socks?",
    ));

    expect(response.body.card).toBeUndefined();
    expect(response.body.reply).toContain("Merino Socks");
    expect(response.body.reply).toContain("unavailable");
    expect(response.body.reply).toContain("Trail Cap");
  });

  it("resumes negotiation A at its quantity after negotiation B uses the same shopper", async () => {
    const base = await start();
    const catalog = await products(base);
    const trail2 = catalog.find(product => product.title === "Trail Runner 2")!;
    const socks = catalog.find(product => product.title === "Merino Socks")!;
    const shopperId = "resume-a-after-b";
    const a = await chat(base, productPayload(trail2, shopperId, "Could you do 3 pairs for $390 total? I am training for a trail race."));
    expect(a.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", qty: 3 });
    const b = await chat(base, productPayload(socks, shopperId, "Could you do $15? I am buying socks too."));
    expect(b.body.card.option.items[0]).toMatchObject({ title: "Merino Socks", qty: 1 });

    const resumed = await chat(base, productPayload(trail2, shopperId, "Could you do $390 total?", { negotiationId: a.body.negotiationId }));
    expect(resumed.body.negotiationId).toBe(a.body.negotiationId);
    expect(resumed.body.card).toMatchObject({ round: 2 });
    expect(resumed.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", qty: 3 });
    expect(resumed.body.card.option.items).toHaveLength(1);
    expect(JSON.stringify(resumed.body.card)).not.toContain("socks");
  });

  it("uses the current Trail Runner 2 page product and quantity one after a socks quantity two turn", async () => {
    const base = await start();
    const catalog = await products(base);
    const socks = catalog.find(product => product.title === "Merino Socks")!;
    const trail2 = catalog.find(product => product.title === "Trail Runner 2")!;
    const shopperId = "plain-these-after-socks";
    const socksOffer = await chat(base, productPayload(socks, shopperId, "Could you do 2 pairs for $30 total?"));
    expect(socksOffer.body.card.option.items[0]).toMatchObject({ title: "Merino Socks", qty: 2 });

    const trailOffer = await chat(base, productPayload(trail2, shopperId, "Can you do $120 for these?"));
    expect(trailOffer.body.card.option.items[0]).toMatchObject({ title: "Trail Runner 2", qty: 1 });
  });
});

function backboardCompleted(content: string): Response {
  return new Response(`data: ${JSON.stringify({
    type: "run_ended",
    status: "completed",
    final_content: content,
    thread_id: `thread-${Math.random()}`,
    assistant_id: "assistant",
  })}\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function shopifyProduct(id: string, title: string, handle: string, productType: string, price: string, cost: string, inventory: number) {
  return {
    id: `gid://shopify/Product/${id}`,
    title,
    handle,
    productType,
    featuredImage: null,
    metafield: { value: "2026-06-01" },
    variants: { nodes: [{
      id: `gid://shopify/ProductVariant/${id}01`,
      title: title === "Merino Socks" ? "S/M" : "Default Title",
      sku: `${handle}-default`,
      price,
      inventoryQuantity: inventory,
      inventoryItem: { tracked: true, unitCost: { amount: cost, currencyCode: "CAD" } },
    }] },
  };
}

it("allows the renamed development storefront to send homepage chat requests", async () => {
  const base = await start();
  const origin = "https://dealifytest.myshopify.com";
  const response = await fetch(base + "/api/chat", {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
  });
  expect(response.status).toBe(204);
  expect(response.headers.get("access-control-allow-origin")).toBe(origin);
});

it("keeps the requested quantity and caps the homepage offer at the listed price", async () => {
  const base = await start();
  const { body } = await chat(base, { shopperId: "homepage-ridge", message: "can you give me 2 ridge lite for $200", page: { type: "index" } });
  expect(body.card, body.reply).toBeDefined();
  expect(body.card.option.items).toEqual([expect.objectContaining({ title: "Ridge Lite", qty: 2 })]);
  expect(body.card.option.listTotal).toBe(19800);
  expect(body.card.option.total).toBeLessThanOrEqual(19800);
});

it("offers only eligible variants when the first size is missing its cost", async () => {
  const variants = [null, { amount: "45", currencyCode: "CAD" }].map((unitCost, index) => ({
    id: "gid://shopify/ProductVariant/" + (index + 1), title: "Size " + (index + 1),
    price: index ? "100" : "80", inventoryQuantity: 5, inventoryItem: { unitCost },
  }));
  const base = await start({
    env: { PUBLIC_APP: "true", SHOPIFY_SHOP: "store" },
    accessToken: async () => "test",
    fetchImpl: async () => Response.json({ data: { shop: { currencyCode: "CAD" }, products: {
      nodes: [{ id: "gid://shopify/Product/1", title: "Runner", handle: "runner", variants: { nodes: variants } }],
    } } }),
  });
  const { items } = await (await fetch(base + "/api/products?handle=runner")).json();
  expect(items[0]).toMatchObject({
    openToOffers: true, selectedVariantNumericId: "2", listPrice: 10000, sizes: ["Size 2"],
    variants: [{ available: false }, { available: true }],
  });
  expect(JSON.stringify(items)).not.toContain("unitCost");
});

it("explains rule-based mode when AI is disabled", async () => {
  const base = await start();
  const shopperId = "homepage-mode";
  const config = await fetch(base + "/api/voice/config").then(response => response.json());
  expect(config.aiEnabled).toBe(false);
  const { body } = await chat(base, { shopperId, message: "What LLM model are you using?" });
  expect(body.reply).toContain("rule-based");
  expect(body.reply).not.toContain("Backboard");
});

describe("development store preview", () => {
  const env = { STOREFRONT_PREVIEW: "true", SHOPIFY_SHOP: "dealifytest.myshopify.com" };
  it("shows the live catalog price without a database, third-party chat or a redeemable offer", async () => {
    const product = shopifyProduct("14", "Ridge Lite", "ridge-lite", "Shoes", "99", "52", 6);
    const requests: string[] = [];
    const base = await start({
      env: { ...env, BACKBOARD_API_KEY: "unused", ELEVENLABS_API_KEY: "unused", SUPABASE_URL: "https://offline.example", SUPABASE_SECRET_KEY: "unused" },
      accessToken: async () => "test",
      fetchImpl: async (url, init) => {
        requests.push(String(url));
        expect(JSON.parse(String(init?.body)).query).toContain("query BazaarProducts");
        return Response.json({ data: { shop: { currencyCode: "CAD" }, products: { nodes: [product] } } });
      },
    });
    const health = await fetch(base + "/health").then(r => r.json());
    expect(health).toMatchObject({ ok: true, preview: true, ownerPolicyConfigured: false, mirrorSource: "shopify-admin", products: 1 });
    const { body } = await chat(base, { shopperId: "preview", message: "can you give me 2 ridge lite for $200" });
    expect(body.reply).toContain("$198");
    expect(body.card).toMatchObject({ status: "paused", option: { total: 19800, items: [{ qty: 2 }] } });
    expect(body.card.disclosure[1]).toMatch(/preview/i);
    expect(JSON.stringify(body)).not.toMatch(/"cost"|unitCost|floorPct|checkoutUrl|only this card is binding/i);
    const accept = await fetch(base + "/api/accept", { method: "POST", body: JSON.stringify({ shopperId: "preview", offerId: body.card.offerId, negotiationId: body.card.negotiationId }) });
    expect(accept.status).toBe(403);
    expect(await accept.json()).toMatchObject({ error: "preview_only" });
    expect((await fetch(base + "/api/console/state")).status).toBe(401);
    expect((await fetch(base + "/api/public-config")).status).toBe(503);
    expect(await fetch(base + "/api/voice/config").then(r => r.json())).toMatchObject({ enabled: false, aiEnabled: false, preview: true });
    const next = await chat(base, { shopperId: "preview", message: "Could you do $170 total for both pairs?", negotiationId: body.negotiationId });
    expect(next.body.card).toMatchObject({ round: 2, status: "paused", option: { items: [{ qty: 2 }] } });
    expect(next.body.card.option.total).toBeLessThan(19800);
    expect((await chat(base, { shopperId: "preview", message: "What model are you using?" })).body.reply).toContain("example");
    expect(await fetch(base + "/console").then(r => r.text())).toContain("Pricing preview");
    expect(requests).toHaveLength(1);
  });

  it("never quotes seed prices when Shopify is offline", async () => {
    const base = await start({ env, accessToken: async () => "test", fetchImpl: async () => new Response(null, { status: 503 }) });
    expect((await fetch(base + "/health")).status).toBe(503);
    const { body } = await chat(base, { shopperId: "offline", message: "can you give me 2 ridge lite for $200" });
    expect(body.card).toBeUndefined();
    expect(body.reply).toContain("catalog");
  });

  it("cannot run for public app tenants or other stores", async () => {
    await expect(start({ env: { ...env, PUBLIC_APP: "true" } })).rejects.toThrow(/preview/i);
    await expect(start({ env: { ...env, SHOPIFY_SHOP: "other" } })).rejects.toThrow(/preview/i);
  });
});
