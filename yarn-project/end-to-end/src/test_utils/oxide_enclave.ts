import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Buffer32 } from '@aztec-labs/foundation/buffer';

import { LocalEnclave } from '@oxide/end-to-end/dest/src/test_utils/tee/local_enclave.js';
import type { P256PublicKey } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';
import { PortalLink } from '@oxide/oxide-lib/types.js';
import { EnclaveSession, processFrame } from '@oxide/tee-enclave/rpc.js';
import { SignatureBudget } from '@oxide/tee-enclave/signature_budget.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';
import { createEnclaveKeyMaterial } from '@oxide/tee-enclave/worker_data.js';
import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';

type Link = Parameters<typeof PortalLink.from>[0];

class EnclaveSigner extends LocalTeeSigner {
  constructor(
    private readonly key: Buffer32,
    link: PortalLink,
    private readonly signatures: SignatureBudget,
    private readonly encryptionKey: P256PublicKey,
  ) {
    super(key, link, signatures);
  }

  override get encryptionPublicKey(): P256PublicKey {
    return this.encryptionKey;
  }

  override withPortalLink(link: Link): EnclaveSigner {
    return new EnclaveSigner(this.key, PortalLink.from(link), this.signatures, this.encryptionKey);
  }
}

export class OxideEnclave {
  down = false;

  private constructor(
    readonly signer: LocalEnclave,
    readonly url: string,
    private readonly server: Server,
  ) {}

  static async start(): Promise<OxideEnclave> {
    const material = await createEnclaveKeyMaterial({ attest: () => Promise.resolve(Buffer.alloc(1)) });
    const budget = SignatureBudget.create();
    const session = new EnclaveSession(material, budget);
    const server = createServer((request, response) => {
      void buffer(request).then(async body => {
        if (enclave.down) {
          response.statusCode = 503;
          response.end();
          return;
        }
        const [payload] = new FrameReader().push(body);
        response.end(frame(await processFrame(session, payload)));
      });
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    const signer = new EnclaveSigner(
      material.signingKey,
      PortalLink.from({
        l1Portal: EthAddress.ZERO,
        l2Token: AztecAddress.ZERO,
        teeRegistry: EthAddress.ZERO,
      }),
      budget,
      material.encryptionKeypair.publicKey,
    );
    const enclave = new OxideEnclave(new LocalEnclave(signer, 0n), `http://127.0.0.1:${port}/`, server);
    return enclave;
  }

  stop(): void {
    this.server.close();
  }
}
