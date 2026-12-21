# signalk-brimvord

A [Signal K](https://signalk.org) plugin that sends selected data from your boat to [Brimvord](https://brimvord.com), a cloud service for monitoring a boat remotely and sharing its data with family and friends.

The plugin runs on the boat, in a Signal K server (for example on a Victron Cerbo GX with Venus OS Large, or a Raspberry Pi). It sends only the signals you select, only for your own vessel, over HTTPS. The boat always initiates the connection.

## Status

The plugin itself is not written yet. This repository currently contains the API contract.

## API contract

The contract between the plugin and the Brimvord API is defined as JSON Schema in [`contracts/v1`](contracts/v1). See [`contracts/v1/README.md`](contracts/v1/README.md) for endpoints, authentication, status codes and limits.

Check the schemas against the examples:

```bash
npm ci
npm test
```

## License

[Apache-2.0](LICENSE)
