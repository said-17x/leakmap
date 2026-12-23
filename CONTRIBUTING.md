# Contributing

The most useful thing you can send is a leak that leakmap missed, or a false alarm. Include the `create table`, its policies, and any function involved. Leave out real data.

```bash
npm install
npm test        # runs against a Postgres inside Node, so you don't need a database
npm run demo    # rebuilds docs/example.html
```

`test/fixture.js` is a made-up booking app with holes put there on purpose. A fix starts with a new hole, or a new safe table, in that file and a test that fails.

leakmap must never leave a trace in the database it tests. Everything runs inside one transaction that is rolled back.
