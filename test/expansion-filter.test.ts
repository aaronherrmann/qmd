import { describe, expect, test } from "vitest";
import { filterExpansions, type ExpandedQuery } from "../src/store.js";

const lex = (query: string): ExpandedQuery => ({ type: "lex", query });
const vec = (query: string): ExpandedQuery => ({ type: "vec", query });
const hyde = (query: string): ExpandedQuery => ({ type: "hyde", query });

describe("filterExpansions (#909)", () => {
  test("drops rewrites that share only function words with the query", () => {
    const good = vec("How should a startup choose between big logos and many customers?");
    expect(filterExpansions("When should an AI startup chase big logos versus signing many customers?", [
      lex("How should an"), good,
    ])).toEqual([good]);
  });

  test("drops vec and hyde lines about something else", () => {
    expect(filterExpansions("What are people actually using Buzz for?", [
      vec("Understanding the role of social commentary platforms"),
      hyde("Guide to creating platforms."),
      vec("Buzz use cases"),
    ])).toEqual([vec("Buzz use cases")]);
  });

  test("drops a lex line cut off before the query words its vec line keeps", () => {
    const full = vec("definition of gross margin in business");
    expect(filterExpansions("How is gross margin defined?", [lex("definition of gross"), full])).toEqual([full]);
  });

  test("keeps a lex line that opens a vec line without losing query words", () => {
    const lines = [lex("Explaining gross margin"), vec("Explaining gross margin and its importance")];
    expect(filterExpansions("What is our gross margin metric?", lines)).toEqual(lines);
  });

  test("accepts abbreviations, inflections and possessives of query words", () => {
    const lines = [lex("authentication configuration"), vec("Stripe's companies")];
    expect(filterExpansions("auth config", lines)).toEqual([lines[0]]);
    expect(filterExpansions("stripe company", lines)).toEqual([lines[1]]);
  });

  test("drops looping output and strips stray think tags", () => {
    expect(filterExpansions("startup logos", [
      hyde(`Startup logos shape future ${"impact. ".repeat(200)}`),
      hyde("Startup logos build trust.</think>"),
    ])).toEqual([hyde("Startup logos build trust.")]);
  });

  test("does not judge words for queries without content words or outside Latin script", () => {
    const lines = [lex("anything"), vec("something else")];
    expect(filterExpansions("how do I", lines)).toEqual(lines);
    expect(filterExpansions("東京の天気", lines)).toEqual(lines);
    expect(filterExpansions("погода в Москве", lines)).toEqual(lines);
  });
});
