# What belongs inside the five-second send test? (#780)

Load the directory’s lazy sign-in module in `beforeAll` because its first import can consume most of the deadline on a cold shard. Keep sign-in itself, every Worker call and all assertions inside the timed case so the test can run first or alone.

Decided by the local lead for [#780](https://github.com/politburo/politburo/issues/780), 2 Jan 2027 UTC.
