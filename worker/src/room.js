const PENDING_TTL_MS = 10 * 60 * 1000;
const PRESENCE_TTL_MS = 15 * 1000;
const MAX_COORD = 1e6;

function validCoord(v) {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function boardKeyFor(siteOrigin, pluginId, shareId) {
  return JSON.stringify([siteOrigin, pluginId, shareId]);
}

/** SQLite-backed Durable Object storing OAuth sessions, card placements, and presence. */
export class CanvasBoardRoom {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql;
    this.env = env;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_pending (
        state TEXT PRIMARY KEY,
        browser_nonce TEXT NOT NULL,
        site_origin TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        share_id TEXT NOT NULL,
        verifier TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        token_endpoint TEXT NOT NULL,
        revoke_endpoint TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        site_origin TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        share_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        token_endpoint TEXT NOT NULL,
        revoke_endpoint TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cards (
        board_key TEXT NOT NULL,
        card_id TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (board_key, card_id)
      );
      CREATE TABLE IF NOT EXISTS presence (
        board_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        label TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (board_key, session_id)
      );
      CREATE TABLE IF NOT EXISTS board_migrations (
        board_key TEXT PRIMARY KEY,
        migrated_at INTEGER NOT NULL
      );
    `);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();
    if (request.method !== "POST") return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return Response.json({ error: "INVALID_JSON" }, { status: 400 });

    if (url.pathname === "/pending/put") {
      this.sql.exec("DELETE FROM oauth_pending WHERE expires_at <= ?", now);
      if (typeof body.browserNonce !== "string" || !body.browserNonce) {
        return Response.json({ error: "INVALID_NONCE" }, { status: 400 });
      }
      this.sql.exec(
        `INSERT OR REPLACE INTO oauth_pending
         (state, browser_nonce, site_origin, plugin_id, share_id, verifier, client_id, redirect_uri, token_endpoint, revoke_endpoint, resource, scope, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        body.state, body.browserNonce, body.siteOrigin, body.pluginId, body.shareId, body.verifier,
        body.clientId, body.redirectUri, body.tokenEndpoint, body.revokeEndpoint,
        body.resource, body.scope, now + PENDING_TTL_MS,
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/pending/consume") {
      this.sql.exec("DELETE FROM oauth_pending WHERE expires_at <= ?", now);
      if (typeof body.browserNonce !== "string" || !body.browserNonce) {
        return Response.json({ flow: null, error: "MISSING_NONCE" });
      }
      const rows = this.sql.exec("SELECT * FROM oauth_pending WHERE state = ?", body.state).toArray();
      if (!rows.length) return Response.json({ flow: null });
      const row = rows[0];
      // Do not consume or replace the initiating browser's pending flow on mismatch.
      if (!constantTimeEqual(row.browser_nonce, body.browserNonce)) {
        return Response.json({ flow: null, error: "NONCE_MISMATCH" });
      }
      this.sql.exec("DELETE FROM oauth_pending WHERE state = ?", body.state);
      return Response.json({
        flow: {
          state: row.state,
          siteOrigin: row.site_origin,
          pluginId: row.plugin_id,
          shareId: row.share_id,
          verifier: row.verifier,
          clientId: row.client_id,
          redirectUri: row.redirect_uri,
          tokenEndpoint: row.token_endpoint,
          revokeEndpoint: row.revoke_endpoint,
          resource: row.resource,
          scope: row.scope,
        },
      });
    }

    if (url.pathname === "/session/put") {
      this.sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);
      this.sql.exec(
        `INSERT INTO sessions
         (session_id, site_origin, plugin_id, share_id, access_token, refresh_token, token_endpoint, revoke_endpoint, client_id, scope, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        body.sessionId, body.siteOrigin, body.pluginId, body.shareId, body.accessToken,
        body.refreshToken ?? null, body.tokenEndpoint, body.revokeEndpoint,
        body.clientId, body.scope, now, now + body.expiresIn * 1000,
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/session/get") {
      this.sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);
      const rows = this.sql.exec("SELECT * FROM sessions WHERE session_id = ?", body.sessionId).toArray();
      if (!rows.length) return Response.json({ session: null });
      const row = rows[0];
      return Response.json({
        session: {
          sessionId: row.session_id,
          siteOrigin: row.site_origin,
          pluginId: row.plugin_id,
          shareId: row.share_id,
          accessToken: row.access_token,
          refreshToken: row.refresh_token,
          tokenEndpoint: row.token_endpoint,
          revokeEndpoint: row.revoke_endpoint,
          clientId: row.client_id,
          scope: row.scope,
        },
      });
    }

    if (url.pathname === "/session/delete") {
      this.sql.exec("DELETE FROM sessions WHERE session_id = ?", body.sessionId);
      this.sql.exec("DELETE FROM presence WHERE session_id = ?", body.sessionId);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/presence/delete") {
      this.sql.exec("DELETE FROM presence WHERE session_id = ?", body.sessionId);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/board/migration-status") {
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      const rows = this.sql.exec("SELECT 1 FROM board_migrations WHERE board_key = ?", boardKey).toArray();
      return Response.json({ migrated: rows.length > 0 });
    }

    if (url.pathname === "/board/export") {
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      const cards = this.sql.exec(
        "SELECT card_id, x, y, version FROM cards WHERE board_key = ? ORDER BY card_id",
        boardKey,
      ).toArray().map(r => ({ id: r.card_id, x: r.x, y: r.y, version: r.version }));
      return Response.json({ cards });
    }

    if (url.pathname === "/board/migrate") {
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      const done = this.sql.exec("SELECT 1 FROM board_migrations WHERE board_key = ?", boardKey).toArray();
      if (!done.length) {
        for (const card of Array.isArray(body.cards) ? body.cards : []) {
          if (typeof card?.id === "string" && card.id && validCoord(card.x) && validCoord(card.y) &&
              Number.isInteger(card.version) && card.version >= 1) {
            this.sql.exec(
              "INSERT OR IGNORE INTO cards (board_key, card_id, x, y, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
              boardKey, card.id, card.x, card.y, card.version, now,
            );
          }
        }
        this.sql.exec(
          "INSERT OR IGNORE INTO board_migrations (board_key, migrated_at) VALUES (?, ?)",
          boardKey, now,
        );
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/board/state") {
      const { siteOrigin, pluginId, shareId, sessionId, label, validCardIds } = body;
      const move = body.change ?? body.move ?? null;
      if (typeof siteOrigin !== "string" || typeof pluginId !== "string" ||
          typeof shareId !== "string" || typeof sessionId !== "string") {
        return Response.json({ error: "INVALID_BOARD_REQUEST" }, { status: 400 });
      }
      const boardKey = boardKeyFor(siteOrigin, pluginId, shareId);
      let conflict = false;
      if (move) {
        if (move.remove) {
          return Response.json({ error: "REMOVE_NOT_ALLOWED" }, { status: 400 });
        }
        if (typeof move.id !== "string" || !move.id || !validCoord(move.x) || !validCoord(move.y) ||
            (move.version !== null && (!Number.isInteger(move.version) || move.version < 0))) {
          return Response.json({ error: "INVALID_POSITION" }, { status: 400 });
        }
        if (Array.isArray(validCardIds) && !validCardIds.includes(move.id)) {
          return Response.json({ error: "UNKNOWN_PLACEMENT" }, { status: 400 });
        }
        const existing = this.sql.exec(
          "SELECT version FROM cards WHERE board_key = ? AND card_id = ?",
          boardKey, move.id,
        ).toArray();
        if (!existing.length) {
          if (move.version !== null) {
            conflict = true;
          } else {
            this.sql.exec(
              "INSERT INTO cards (board_key, card_id, x, y, version, updated_at) VALUES (?, ?, ?, ?, 1, ?)",
              boardKey, move.id, move.x, move.y, now,
            );
          }
        } else if (existing[0].version !== move.version) {
          conflict = true;
        } else {
          this.sql.exec(
            "UPDATE cards SET x = ?, y = ?, version = version + 1, updated_at = ? WHERE board_key = ? AND card_id = ? AND version = ?",
            move.x, move.y, now, boardKey, move.id, move.version,
          );
        }
      }
      const peerLabel = typeof label === "string" && label.trim() ? label.trim().slice(0, 48) : "Collaborator";
      this.sql.exec(
        "INSERT OR REPLACE INTO presence (board_key, session_id, label, seen_at) VALUES (?, ?, ?, ?)",
        boardKey, sessionId, peerLabel, now,
      );
      this.sql.exec("DELETE FROM presence WHERE seen_at <= ?", now - PRESENCE_TTL_MS);

      const cards = this.sql.exec(
        "SELECT card_id, x, y, version FROM cards WHERE board_key = ? ORDER BY card_id",
        boardKey,
      ).toArray().map(r => ({ id: r.card_id, x: r.x, y: r.y, version: r.version }));
      const people = this.sql.exec(
        "SELECT label FROM presence WHERE board_key = ? ORDER BY seen_at DESC",
        boardKey,
      ).toArray().map(r => r.label);
      return Response.json({ cards, conflict, people });
    }

    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }
}
