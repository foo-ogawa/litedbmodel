import { ConnectionRegistryBuilder, DEFAULT_CONNECTION, type ConnectionRegistry, type ReaderWriterPools } from '../../src/scp/connection-routing';

/** A registry of one database, the default one. */
export const defaultRegistry = (pools: ReaderWriterPools): ConnectionRegistry => new ConnectionRegistryBuilder().add(DEFAULT_CONNECTION, pools).build();
