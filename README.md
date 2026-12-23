# leakmap

**Find out if one customer can see another customer's data, before a customer does.**

leakmap signs in to your Supabase database as people who shouldn't have access, tries to read, add, change and delete other customers' rows, and draws you a map of what got through.

[![The map: tables down the side, a stranger and another customer across the top, and red drops where data gets out](docs/preview.png)](https://said-17x.github.io/leakmap/example.html)

[See a full example map](https://said-17x.github.io/leakmap/example.html)

## Try it

Start your local Supabase (`supabase start`), then run this in your project folder:

```sh
npx github:said-17x/leakmap --html map.html
```

There is nothing to set up. leakmap works out which table holds your customers, which table links users to them, and how every other table leads back to one. If your local database is empty, it makes up two customers for the test. Everything happens in one transaction that is undone at the end.

It needs Node 20 or newer.

## What it finds

- Tables where row level security was never turned on
- Policies that let in anyone who is signed in, when you meant members only
- Rows you can't read but can still write into someone else's account
- Views that ignore the rules of the tables underneath
- `security definer` functions that change or delete a customer's data without checking who is asking

That last one is the easiest to miss. Every table rule can be right, and one function can still walk around them all.

## Tell it what is meant to be open

A price list or a booking page is supposed to be public. Say so in `leakmap.json`, and leakmap stops reporting it:

```json
{
  "allow": ["services:read", "stranger:reviews:read", "create_booking"]
}
```

If the guesses are wrong, set `"tenant"` to the table where each row is one customer, and `"members"` to the table that links users to them. Apps with no companies or teams are checked user by user.

## Run it on every change

leakmap exits with `1` when something leaks and `2` when it couldn't test, so it can stop a bad change from being merged:

```yaml
- uses: supabase/setup-cli@v1
- run: supabase start
- run: npx --yes github:said-17x/leakmap
```

<details>
<summary>All options</summary>

| Option | What it does |
| --- | --- |
| `--db <url>` | Another database. `LEAKMAP_DB` works too. The default is your local Supabase. |
| `--schema <name>` | Schema to test. Repeat it for more. The default is `public`. |
| `--tenant <table>`, `--members <table>` | Correct the guesses. |
| `--allow <rule>` | Something that is meant to be open. Repeatable. |
| `--html <file>`, `--json <file>` | Save the map, or the raw results. |
| `--no-fill` | Test only with rows you already have. |
| `--no-functions` | Only test tables. |
| `--allow-remote` | Permit a database that isn't on your computer. |

</details>

## Please know

- **Use a local or test database.** leakmap really does try to delete rows. It undoes it all, but triggers run during the test, ID counters move forward, and rows are locked while it works. It refuses databases that aren't on your computer unless you insist.
- **A clean map is not proof.** It means these attempts failed. It doesn't test file storage, realtime, your API routes, or server code that uses the service key.
- **"Not tested" means not tested.** Some functions need a value leakmap can't guess, so it lists them for you to check.
- **Read the suggested SQL before using it.** It is a starting point that doesn't know your app.

## Other tools

[Supabase's own database linter](https://supabase.com/docs/guides/database/database-advisors) reads your rules and warns about common mistakes without running anything. Use it as well. leakmap's part is trying the door handles, including the functions.

## Contributing

Found a leak it missed, or a false alarm? [Open an issue](https://github.com/said-17x/leakmap/issues) with the table and its policies. See [CONTRIBUTING.md](CONTRIBUTING.md).

MIT licensed. Made by [Mohamad Said Sazid](https://github.com/said-17x).
