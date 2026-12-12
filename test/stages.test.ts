import { describe, expect, it } from "vitest";
import { Stages, decodeCursor, encodeCursor, type Fetcher } from "../src/connectors/stages.js";

/** A list served from fixed pages; tokens are "t1", "t2", ... */
function pages<R>(...ps: R[][]): Fetcher<R> {
  return async (token) => {
    const i = token === undefined ? 0 : Number(token.slice(1));
    return { rows: ps[i] ?? [], ...(i + 1 < ps.length ? { next: `t${i + 1}` } : {}) };
  };
}

async function drainStages<T>(run: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>) {
  const out: T[][] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 50; guard++) {
    const p = await run(cursor);
    out.push(p.items);
    if (p.nextCursor === undefined) return out;
    cursor = p.nextCursor;
  }
  throw new Error("did not terminate");
}

describe("Stages", () => {
  it("round-trips cursors and rejects garbage", () => {
    expect(decodeCursor(encodeCursor({ s: 2, o: "abc", i: 3, n: "x" }))).toEqual({ s: 2, o: "abc", i: 3, n: "x" });
    expect(() => decodeCursor(Buffer.from('{"s":"x","i":0}').toString("base64url"))).toThrow(/invalid cursor/);
  });

  it("runs fixed, flat and nested stages in order, one call per page", async () => {
    const st = new Stages();
    const steps = [
      Stages.fixed(["fixed"]),
      st.flat(pages(["a"], ["b"]), (r) => [r]),
      st.nested(
        "outer",
        pages(["x", "y"], [], ["z"]), // includes an empty outer page
        (o) => (o === "x" ? pages([`${o}1`], [`${o}2`]) : pages([`${o}1`])),
        (o, r) => [`${o}:${r}`],
      ),
    ];
    const calls = await drainStages((c) => st.run(steps, c));
    expect(calls).toEqual([["fixed"], ["a"], ["b"], ["x:x1"], ["x:x2"], ["y:y1"], [], ["z:z1"]]);
  });

  it("treats an inner 'gone' error as an empty list and rethrows others", async () => {
    const st = new Stages();
    const gone = new Error("gone");
    const step = st.nested(
      "o",
      pages(["a", "b"]),
      (o) => async () => {
        if (o === "a") throw gone;
        return { rows: ["ok"] };
      },
      (o, r) => [`${o}:${r}`],
      { isGone: (e) => e === gone },
    );
    const calls = await drainStages((c) => st.run([step], c));
    expect(calls.flat()).toEqual(["b:ok"]);

    const strict = st.nested("o2", pages(["a"]), () => async () => Promise.reject(new Error("boom")), () => []);
    await expect(st.run([strict], undefined)).rejects.toThrow("boom");
  });
});
