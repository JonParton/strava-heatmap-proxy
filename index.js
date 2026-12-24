const Router = require("./router");
const { isKnownActivity } = require("./activities");

// The Cloudflare worker runtime populates these globals.
//
// `globalThis` solves the chicken-and-egg problem of not being able to deploy
// the worker without the secret defined, and not being able to define the secret
// without the working already being deployed. See here for more context:
// https://github.com/cloudflare/wrangler/issues/1418
const Env = {
  STRAVA_ID: globalThis.STRAVA_ID,
  STRAVA_SESSION: globalThis.STRAVA_SESSION,
  PROXY_TOKEN: globalThis.PROXY_TOKEN,
  TILE_CACHE_SECS: +TILE_CACHE_SECS || 0,
  ALLOWED_ORIGINS: (globalThis.ALLOWED_ORIGINS || "*").split(","),
};

addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event));
});

const NOT_FOUND = () => new Response("not found", { status: 404 });

// Every request must carry the PROXY_TOKEN secret as its first path segment:
// /<token>/global/... or /<token>/personal/... Fails closed when the secret is
// unset.
function hasValidToken(request) {
  const expected = Env.PROXY_TOKEN;
  if (!expected) return false;

  const given = new URL(request.url).pathname.split("/")[1] || "";
  if (given.length !== expected.length) return false;

  // Compare without bailing out early on the first mismatch.
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

async function handleRequest(event) {
  try {
    // Must run before the cache lookup, so cached tiles are gated too.
    if (!hasValidToken(event.request)) {
      return NOT_FOUND();
    }

    let response = await caches.default.match(event.request.url);

    if (!response) {
      const r = new Router();
      r.get("/[^/]+/(personal|global|weekly)/.*", (req) =>
        handleTileProxyRequest(req, event),
      );

      response = await r.route(event.request);

      if (Env.TILE_CACHE_SECS > 0 && response.status === 200) {
        // Strava rebuilds the weekly heatmap every day, so its tiles are kept
        // for a shorter time than the all-time ones.
        const isWeekly =
          new URL(event.request.url).pathname.split("/")[2] === "weekly";
        const cacheSecs = isWeekly
          ? Math.min(Env.TILE_CACHE_SECS, WEEKLY_CACHE_SECS)
          : Env.TILE_CACHE_SECS;

        response = new Response(response.body, response);
        // Replace Strava's own Cache-Control rather than adding a second one.
        response.headers.set("Cache-Control", `max-age=${cacheSecs}`);
        event.waitUntil(
          caches.default.put(event.request.url, response.clone()),
        );
      }
    }

    return response;
  } catch (err) {
    return new Response(`err in request handler: ${err}`, { status: 500 });
  }
}

// Exchange our session cookie for fresh CloudFront credentials via /maps.
async function refreshCloudFrontCookies() {
  const resp = await fetch("https://www.strava.com/maps", {
    headers: {
      Cookie: `_strava4_session=${Env.STRAVA_SESSION}`,
      Referer: "https://www.strava.com/",
      Origin: "https://www.strava.com",
    },
    redirect: "manual",
  });

  const cookieNames = [
    "CloudFront-Key-Pair-Id",
    "CloudFront-Policy",
    "CloudFront-Signature",
    "_strava_idcf",
  ];

  const cookies = {};
  let expiry = 0;

  for (const header of resp.headers.getAll("set-cookie")) {
    const match = header.match(/^([^=]+)=([^;]*)/);
    if (!match) continue;
    const [_, name, value] = match;

    if (value && cookieNames.includes(name)) {
      cookies[name] = value;
    } else if (name === "_strava_CloudFront-Expires" && value) {
      expiry = parseInt(value, 10);
    }
  }

  if (cookieNames.some((name) => !cookies[name])) {
    throw new Error(
      "Failed to obtain CloudFront cookies from Strava — session may be invalid",
    );
  }

  const cookieStr = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

  return { cookies: cookieStr, expiry };
}

const KV_KEY = "strava_cloudfront_cookies";
const REFRESH_BUFFER_MS = 5 * 60 * 1000; // refresh 5 minutes before expiry

// in-memory cache, persists across requests within an isolate
let COOKIE_CACHE = null;

// Get valid CloudFront cookies, refreshing if needed.
async function getCloudFrontCookies(event) {
  const now = Date.now();

  if (COOKIE_CACHE && COOKIE_CACHE.expiry > now + REFRESH_BUFFER_MS) {
    return COOKIE_CACHE.cookies;
  }

  const fromKv = await STRAVA_HEATMAP_PROXY_COOKIES.get(KV_KEY, {
    type: "json",
  });

  if (fromKv && fromKv.expiry && fromKv.expiry > now + REFRESH_BUFFER_MS) {
    COOKIE_CACHE = fromKv;
    return COOKIE_CACHE.cookies;
  }

  COOKIE_CACHE = await refreshCloudFrontCookies();

  const ttlSecs = Math.max(Math.floor((COOKIE_CACHE.expiry - now) / 1000), 60);
  event.waitUntil(
    STRAVA_HEATMAP_PROXY_COOKIES.put(KV_KEY, JSON.stringify(COOKIE_CACHE), {
      expirationTtl: ttlSecs,
    }),
  );

  return COOKIE_CACHE.cookies;
}

const PERSONAL_MAP_URL =
  "https://personal-heatmaps-external.strava.com/" +
  "tiles/{strava_id}/{color}/{z}/{x}/{y}{res}.png" +
  "?filter_type={activity}&include_everyone=true" +
  "&include_followers_only=true&respect_privacy_zones=true";

const GLOBAL_MAP_URL =
  "https://content-a.strava.com/" +
  "identified/globalheat/{activity}/{color}/{z}/{x}/{y}{res}.png?v=19{qs}";

// The weekly heatmap: public activities from the last seven days, rebuilt by
// Strava every 24 hours. Subscribers only. It has one size (512px) and two
// colormaps: Strava's own blue-to-red one (anything but "grayscale" gives it),
// and "grayscale", where the pixel value is the heat.
const WEEKLY_MAP_URL =
  "https://content-a.strava.com/" +
  "weeklyheat/{z}/{x}/{y}?sport_types={activity}&format=png" +
  "&colormap={color}&missing=empty";

const WEEKLY_COLORS = ["rainbow", "grayscale"];
const WEEKLY_CACHE_SECS = 3 * 60 * 60;

const BASE_URLS = {
  personal: PERSONAL_MAP_URL,
  global: GLOBAL_MAP_URL,
  weekly: WEEKLY_MAP_URL,
};

// Proxy requests from /kind/color/activity/z/x/y(?@2x).png to baseUrl
async function handleTileProxyRequest(request, event) {
  const url = new URL(request.url);

  const match = url.pathname.match(
    new RegExp(
      "^/[^/]+/(personal|global|weekly)/(\\w+)/(\\w+)/(\\d+)/(\\d+)/(\\d+)(@small|@2x)?\\.png$",
    ),
  );
  if (match === null) {
    return new Response(
      "invalid url, expected: /kind/color/activity/z/x/y.png",
      {
        status: 400,
      },
    );
  }

  const origin = request.headers.get("origin");
  if (!Env.ALLOWED_ORIGINS.includes("*")) {
    if (origin !== null && !Env.ALLOWED_ORIGINS.includes(origin)) {
      return new Response("Origin not allowed", { status: 403 });
    }
  }

  const [_, kind, color, activity, z, x, y, res] = match;

  if (!isKnownActivity(activity)) {
    return new Response(
      `unknown activity "${activity}", see activities.js for the list`,
      { status: 400 },
    );
  }

  if (kind === "weekly") {
    // Strava ignores an unknown colormap and has no other tile size, so say so
    // here instead of serving something the map source did not ask for.
    if (!WEEKLY_COLORS.includes(color)) {
      return new Response(
        `unknown weekly color "${color}", use one of: ${WEEKLY_COLORS.join(", ")}`,
        { status: 400 },
      );
    }
    if (res) {
      return new Response("weekly tiles have one size, use {y}.png", {
        status: 400,
      });
    }
  }

  const data = {
    strava_id: Env.STRAVA_ID,
    color,
    activity,
    x,
    y,
    z,
    // "@small" and "@2x" as part of the URL don't map 1:1 to Strava's API.
    res: res === "@small" ? "" : res || "",
    qs: res === "@small" ? "&px=256" : "",
  };

  const baseUrl = BASE_URLS[kind];
  // replace templated data in base URL
  const proxyUrl = baseUrl.replace(/\{(\w+)\}/g, (_, key) => data[key]);

  let cookies = await getCloudFrontCookies(event);

  // Personal heatmap needs the session cookie as well
  if (kind === "personal") {
    cookies += `; _strava4_session=${Env.STRAVA_SESSION}`;
  }

  const proxiedRequest = new Request(proxyUrl, {
    method: "GET",
    headers: new Headers({ Cookie: cookies }),
  });

  let response = await fetch(proxiedRequest);
  response = new Response(await response.arrayBuffer(), response);

  if (origin !== null) {
    response.headers.append("Access-Control-Allow-Origin", origin);
  }

  return response;
}
