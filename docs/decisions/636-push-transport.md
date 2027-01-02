# Which push destinations can receive a notice? (#636 row 6)

Check the parsed HTTPS destination against explicit service hosts or their separately approved descendants before registration and again before sending. Refuse redirects so a second destination cannot escape that check. The [lead approved a local transport trial](https://github.com/politburo/politburo/issues/636#issuecomment-8299129248) on 2 Jan 2027 using [a fake service](../../packages/host-cloudflare/tools/web-push/transport.ts).
