# Aviator Paper Bot

A local paper-trading simulator for testing automated betting rules. **It does not connect to Spribe, Aviator, a casino, a player account, or any real-money betting service.** The simulated crash distribution is illustrative and is not Spribe's algorithm.

## Requirements

- Node.js 20 or newer
- npm (bundled with Node.js)

## Run

```bash
npm start
```

Open `http://127.0.0.1:3000`.

For development with automatic server restart:

```bash
npm run dev
```

Run the tests:

```bash
npm test
```

## Included

- Simulated betting / running / ended round lifecycle
- Fixed and conservative stake strategies
- Configurable automatic cash-out threshold
- Session loss and profit limits
- Maximum consecutive-loss and bet-count limits
- Minimum balance reserve
- JSON transaction ledger in `data/ledger.json`
- Server-sent events dashboard
- Start, stop, reset and settings controls
- Automated tests for configuration and strategy behavior

## Important simulation details

- The starting balance is virtual.
- All amounts are displayed as USD labels for convenience; they are not currency transfers.
- A simulated bet is debited when accepted by the simulator.
- A winning simulated cash-out credits stake multiplied by the simulated cash-out multiplier.
- A loss leaves the stake debited.
- The crash multiplier is generated randomly for simulation and is not intended to model or predict actual Aviator results.
- The strategy does not learn or predict future rounds.

## Safety and deployment

This project intentionally has no real-account connector, credential collection, browser-cookie access, reverse-engineered production endpoint, or real-money transaction capability.

The server binds to `127.0.0.1` by default. Keep it local. Do not expose this development dashboard to the public internet without adding authentication, authorization, CSRF protection, rate limiting, TLS termination, operational monitoring and a security review.

A live integration would require an official, authorized provider API and must be implemented separately after reviewing its terms and technical documentation.

## Local claim-watcher test panel

The dashboard includes an isolated claim-watcher lab that reproduces the supplied DOM-observer pattern against simulated buttons. Enable **Automatic claim watcher**, then add claim or continue buttons. The watcher detects matching elements inside `#claimTestArea`, applies the configured 400–1000 ms cooldown (600 ms by default), and clicks them once. The panel reports detections, automatic clicks, pending elements, and event history.

For safety, the observer is scoped to the dashboard's local test area. It does not observe `document.documentElement`, run as a userscript, or interact with external websites or real Aviator controls. This feature only tests DOM mutation handling and simulated click events.
"# aviator-spribe-predictor" 
