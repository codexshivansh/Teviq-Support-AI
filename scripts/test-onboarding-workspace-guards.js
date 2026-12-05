const assert = require('node:assert/strict');
const Module = require('node:module');

let metadata = {};
let brandPresent = false;
let claimedBrandId = null;
let created = 0;
let raceOnCreate = false;
let metadataWrites = 0;
let createdBrandId = null;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent?.filename.endsWith('/controllers/onboarding.controller.js')) {
    if (request === '../services/brand.service') return {
      brandExists: async () => brandPresent,
      createClientWorkspace: async payload => {
        if (raceOnCreate) {
          claimedBrandId = 'client';
          throw Object.assign(new Error('Concurrent ownership claim'), {statusCode:409});
        }
        created++;
        createdBrandId = payload.id;
      },
      deleteBrand: async () => {},
      getClientWorkspaceForOwner: async () => claimedBrandId,
      getBrandById: async () => brandPresent ? { brandName: 'Client', brandCategory: 'Fashion', supportLanguage: 'English', escalationWhatsapp: '+910000000000' } : null,
      updateBrand: async () => {}
    };
    if (request === '../services/clerkMetadata.service') return {
      getMetadataBrandId: value => value.brandId || '',
      getUserPublicMetadata: async () => metadata,
      getClerkClient: () => ({ users: {
        getUser: async () => ({ publicMetadata: metadata }),
        updateUserMetadata: async (_id, { publicMetadata }) => {
          metadataWrites++;
          metadata = publicMetadata;
          return { publicMetadata };
        }
      } })
    };
  }
  return originalLoad.apply(this, arguments);
};
const { saveBrandSetup, completeOnboarding } = require('../controllers/onboarding.controller');
Module._load = originalLoad;

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function invoke(action, body = {}) {
  const res = response();
  await action({ auth: { userId: 'owner' }, body }, res, error => { throw error; });
  return res;
}

(async () => {
  const setup = { brandName: 'Client', brandCategory: 'Fashion', supportLanguage: 'English' };
  metadata = { brandId: 'already-owned' };
  assert.equal((await invoke(saveBrandSetup, setup)).statusCode, 409);
  assert.equal(created, 0);
  metadata = { role: 'teviq_admin' };
  assert.equal((await invoke(saveBrandSetup, setup)).statusCode, 409);
  assert.equal(created, 0);
  metadata = {};
  assert.equal((await invoke(completeOnboarding)).statusCode, 409);
  assert.equal(metadataWrites, 0);
  metadata = { brandId: 'client' };
  assert.equal((await invoke(completeOnboarding)).statusCode, 409);
  brandPresent = true;
  assert.equal((await invoke(completeOnboarding)).statusCode, 200);
  assert.equal(metadata.onboarding_complete, true);
  metadata = {};
  assert.equal((await invoke(saveBrandSetup, setup)).statusCode, 200);
  assert.equal(created, 1);
  assert.match(metadata.brandId, /^client-[a-f0-9]{12}$/);
  assert.equal(metadata.brandId, createdBrandId);
  const firstWorkspaceId = createdBrandId;
  metadata = {};
  claimedBrandId = 'client';
  const recovered = await invoke(saveBrandSetup, { ...setup, brandName: 'Different name' });
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.body.recovered, true);
  assert.equal(metadata.brandId, 'client');
  assert.equal(metadata.escalation_whatsapp, '+910000000000');
  assert.equal(created, 1);
  metadata = {};
  claimedBrandId = null;
  assert.equal((await invoke(saveBrandSetup, setup)).statusCode, 200);
  assert.equal(created, 2);
  assert.match(metadata.brandId, /^client-[a-f0-9]{12}$/);
  assert.notEqual(metadata.brandId, firstWorkspaceId);
  metadata = {};
  raceOnCreate = true;
  const concurrent = await invoke(saveBrandSetup, { ...setup, brandName: 'Second submission' });
  assert.equal(concurrent.statusCode, 200);
  assert.equal(concurrent.body.recovered, true);
  assert.equal(metadata.brandId, 'client');
  assert.equal(created, 2);
  console.log('PASS assigned/admin workspace creation guard and onboarding completion requires an existing workspace');
})().catch(error => { console.error(error); process.exitCode = 1; });
