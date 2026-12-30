import http from "node:http";
import { createHash } from "node:crypto";

const MAX_BODY = 1024 * 1024; // 1 MB
const ALLOWED_ORIGINS = new Set(['http://localhost:5174']);
const CORS_METHODS = 'GET, POST, PUT, PATCH, DELETE';
const CORS_HEADERS = 'Content-Type, If-Match, If-None-Match, Idempotency-Key';
let nextId = 3;

const events = new Map([
  [1, { id: 1, name: "Event 1", date: "2024-06-01" }],
  [2, { id: 2, name: "አዲስ አበባ", date: "2024-06-15" }],
]);


// Runs on EVERY request, so successes and errors both carry the headers
function applyCors(req, res) {
  res.setHeader('Vary', 'Origin'); // the response depends on the Origin header
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', 'ETag, Location');
    return true;
  }
  return false;
}

function handlePreflight(req, res, originAllowed) {
  if (!originAllowed) {
    // No CORS headers means the browser blocks it. The server doesn't need to refuse.
    res.writeHead(204);
    return res.end();
  }
  res.writeHead(204, {
    'Access-Control-Allow-Methods': CORS_METHODS,
    'Access-Control-Allow-Headers': CORS_HEADERS,
    'Access-Control-Max-Age': '600', // the browser can skip the preflight for 10 minutes
  });
  res.end();
}

class HttpError extends Error {
  constructor(status, title, detail, extra = {}) {
    super(detail);
    this.status = status;
    this.title = title;
    this.extra = extra;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const type = req.headers["content-type"] ?? "";
    if (!type.startsWith("application/json")) {
      return reject(
        new HttpError(
          415,
          "Unsupported Media Type",
          "Content-Type must be application/json",
        ),
      );
    }

    if (Number(req.headers["content-length"]) > MAX_BODY) {
      return reject(
        new HttpError(
          413,
          "Content Too Large",
          `Body must be at most ${MAX_BODY} bytes`,
        ),
      );
    }

    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        return reject(
          new HttpError(
            413,
            "Content Too Large",
            `Body must be at most ${MAX_BODY} bytes`,
          ),
        );
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (tooLarge) return;
      const text = Buffer.concat(chunks).toString("utf-8");
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "Bad Request", "Body must be valid JSON"));
      }
    });

    req.on("error", reject);
  });
}

function validateEvent(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return [{ field: "(body)", message: "must be a JSON object" }];
  }
  const errors = [];
  const ALLOWED = ["name", "date", "capacity"];

  if (typeof input.name !== "string" || input.name.trim() === "") {
    errors.push({ field: "name", message: "is required" });
  } else if (input.name.length > 120) {
    errors.push({ field: "name", message: "must be at most 120 characters" });
  }
  if (
    typeof input.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.date) ||
    Number.isNaN(Date.parse(input.date))
  ) {
    errors.push({
      field: "date",
      message: "date is required and must be a valid date in YYYY-MM-DD format",
    });
  }
  if (
    input.capacity !== undefined &&
    (!Number.isInteger(input.capacity) ||
      input.capacity < 1 ||
      input.capacity > 100000)
  ) {
    errors.push({
      field: "capacity",
      message: "must be a number between 1 and 100000",
    });
  }

  // unknown fields: one error each
  for (const key of Object.keys(input)) {
    if (!ALLOWED.includes(key)) {
      errors.push({ field: key, message: "is not allowed" });
    }
  }

  return errors;
}

function etagFor(body) {
  return `"${createHash("sha256").update(body).digest("base64url")}"`;
}

// Does the client already hold this version?
function ifNoneMatchHits(header, etag) {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .includes(etag);
}

function ifMatchHits(header, etag) {
  if (!header) return true;
  if (header.trim() === "*") return true;
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .includes(etag);
}

function sendJsonCached(req, res, data) {
  const body = JSON.stringify(data);
  const etag = etagFor(body);
  const headers = { ETag: etag, "Cache-Control": "no-cache" };

  const ifNoneMatch = ifNoneMatchHits(req.headers["if-none-match"], etag);
  if (ifNoneMatch) {
    res.writeHead(304, headers);
    return res.end();
  }

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

// Adds the ETag but never answers 304. Use it for responses to writes.
function sendJsonWithEtag(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  sendJson(res, status, data, { ETag: etagFor(body), 'Cache-Control': 'no-cache', ...headers });
}

function checkIfMatch(req, res, existing, { required = false } = {}) {
  const header = req.headers['if-match'];
  const current = etagFor(JSON.stringify(existing));

  if (!header) {
    if (required) {
      throw new HttpError(428, 'Precondition Required', 'Send If-Match with the ETag you last fetched');
    }
    return;
  }
  if (header.trim() === '*') return; // "any version": the event exists, so OK

  const tags = header.split(',').map((t) => t.trim()); // strong comparison: no W/ stripping
  if (!tags.includes(current)) {
    res.setHeader('ETag', current); // tell the client which version is current now
    throw new HttpError(412, 'Precondition Failed', 'The event was changed by someone else. Fetch it again.');
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sendError(res, status, title, detail, extra = {}) {
  sendJson(
    res,
    status,
    { type: "about:blank", title, status, detail, ...extra },
    { "Content-Type": "application/problem+json" },
  );
}

function methodNotAllowed(res, allowed) {
  res.writeHead(405, { Allow: allowed.join(", ") });
  res.end();
}

function listEvents(req, res, url) {
  const raw = url.searchParams.get("limit");
  let limit;
  if (raw !== null) {
    limit = Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return sendError(
        res,
        400,
        "Bad Request",
        "Limit must be an integer between 1 and 100",
      );
    }
  }
  sendJsonCached(req, res, [...events.values()].slice(0, limit));
}

function getEvent(req, res, id) {
  const event = events.get(id);
  if (!event)
    throw new HttpError(404, "Not Found", `Event with ID ${id} not found`);
  sendJsonCached(req, res, event);
}

async function createEvent(req, res) {
  const input = await readJsonBody(req);
  const errors = validateEvent(input);
  if (errors.length > 0) {
    throw new HttpError(
      422,
      "Unprocessable Content",
      "The event has invalid fields",
      { errors },
    );
  }

  const event = buildEvent(nextId++, input);

  events.set(event.id, event);
  sendJson(res, 201, event, { Location: `/events/${event.id}` });
}

function buildEvent(id, input) {
  const event = { id, name: input.name.trim(), date: input.date };
  if (input.capacity !== undefined) event.capacity = input.capacity;
  return event;
}

async function replaceEvent(req, res, id) {
  if (!events.has(id)) {
    throw new HttpError(404, "Not Found", `Event with ID ${id} not found`);
  }
  const input = await readJsonBody(req);
  const errors = validateEvent(input);
  if (errors.length > 0) {
    throw new HttpError(
      422,
      "Unprocessable Content",
      "The event has invalid fields",
      { errors },
    );
  }

  checkIfMatch(req, res, events.get(id))
  const event = buildEvent(id, input);
  events.set(id, event);
  sendJsonWithEtag(res, 200, event);
}

async function updateEvent(req, res, id) {
  const existing = events.get(id);
  if (!existing)
    throw new HttpError(404, "Not Found", `Event with ID ${id} not found`);

  const input = await readJsonBody(req);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new HttpError(
      422,
      "Unprocessable Content",
      "Body must be a JSON object",
    );
  }

  const { id: _id, ...current } = existing; // the id is never part of the merge
  const merged = { ...current, ...input }; // unknown keys from the input stay in, so validation sees them
  if (merged.capacity === null) delete merged.capacity; // null means "remove"

  const errors = validateEvent(merged); // validate FIRST
  if (errors.length > 0) {
    throw new HttpError(
      422,
      "Unprocessable Content",
      "The event has invalid fields",
      { errors },
    );
  }

  checkIfMatch(req, res, existing, { required: true })

  const event = buildEvent(id, merged); // build only once the data is known to be valid
  events.set(id, event);
  sendJsonWithEtag(res, 200, event);
}

function deleteEvent(res, id) {
  if (!events.delete(id)) {
    throw new HttpError(404, "Not Found", `Event with ID ${id} not found`);
  }
  res.writeHead(204);
  res.end();
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  const parts = url.pathname.split("/").filter(Boolean);

  if (parts[0] !== "events" || parts.length > 2) {
    throw new HttpError(404, "Not Found", `No route for ${url.pathname}`);
  }

  if (parts.length === 1) {
    if (req.method === "GET") return listEvents(req, res, url);
    if (req.method === "POST") return createEvent(req, res);
    return methodNotAllowed(res, ["GET", "POST"]);
  }

  const id = Number(parts[1]);
  if (!Number.isInteger(id)) {
    throw new HttpError(404, "Not Found", `Event ${parts[1]} does not exist`);
  }

  if (req.method === "GET") return getEvent(req, res, id);
  if (req.method === "PUT") return replaceEvent(req, res, id);
  if (req.method === "DELETE") return deleteEvent(res, id);
  if (req.method === "PATCH") return updateEvent(req, res, id);

  return methodNotAllowed(res, ["GET", "PUT", "DELETE", "PATCH"]);
}

const server = http.createServer(async (req, res) => {
  // const originAllowed = applyCors(req, res);

  // console.log("OriginAllowed: ", originAllowed, "Req: ", req.method, req.headers['access-control-request-method'])

  // if(req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
  //   return handlePreflight(req, res, originAllowed)
  // }

  try {
    await route(req, res);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 413) res.setHeader("Connection", "close");
      return sendError(res, err.status, err.title, err.message, {
        ...err.extra,
      });
    }
    sendError(
      res,
      500,
      "Internal Server Error",
      "An unexpected error occurred",
    );
  }
});

server.listen(3000, () => {
  console.log("Server listening on http://localhost:3000");
});
