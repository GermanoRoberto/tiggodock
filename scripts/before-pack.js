// electron-builder hook: an installer without a valid update key could never update itself again.
const crypto = require('crypto');

module.exports = async (context) => {
  const meta = context.packager.info.metadata;
  const keys = meta.updateKeys || [];
  const valid = keys.length > 0 && keys.every((k) => {
    try {
      return crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
    } catch {
      return false;
    }
  });
  if (!valid) throw new Error('package.json não tem a chave pública em updateKeys. Rode "npm run key" no computador que publica.');
  if (meta.updateUrl) console.warn(`\n*** BUILD DE TESTE: atualiza de ${meta.updateUrl}. NÃO PUBLICAR. ***\n`);
};
