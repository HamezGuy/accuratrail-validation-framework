'use strict';

const {isolatedNativeApi} = require('./isolated-native-api.cjs');
const native = isolatedNativeApi(process.argv[2]);
const endpoint = 'http://169.254.170.2/v4/00000000-0000-4000-8000-000000000001';
process.env.ECS_CONTAINER_METADATA_URI_V4 = endpoint;
global.fetch = async url => {
  if (url !== endpoint) throw new Error('Unexpected external request');
  return Response.json({
    Name: 'api', Type: 'NORMAL', KnownStatus: 'RUNNING', DesiredStatus: 'RUNNING',
    Image: 'registry.example.invalid/accuratrials/api:synthetic', ImageID: 'sha256:' + 'a'.repeat(64),
    Labels: {release: {ui: 'injected', core: '-', training: '-'}},
  });
};
const app = native('./src/app.ts').default;
const server = app.listen(0, '127.0.0.1', () => process.send({port: server.address().port}));
process.on('disconnect', () => server.close(() => process.exit(0)));
