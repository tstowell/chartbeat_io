// Row keys for the one DynamoDB table (see the Data model in the design).
export const META = 'META';
export const roomKey = (name: string) => ({ pk: `ROOM#${name}`, sk: META });
export const screenKey = (name: string) => ({ pk: `SCREEN#${name}`, sk: META });
export const connKey = (screen: string, id: string) => ({ pk: `SCREEN#${screen}`, sk: `CONN#${id}` });
/** Lets $disconnect find a connection's screen with GetItem alone (the ws role has no Scan). */
export const connIdKey = (id: string) => ({ pk: `CONNID#${id}`, sk: META });
export const pushKey = (id: string) => ({ pk: `PUSH#${id}`, sk: META });
export const dashKey = (name: string) => ({ pk: `DASH#${name}`, sk: META });
export const ticketKey = (t: string) => ({ pk: `TICKET#${t}`, sk: META });
export const pairKey = (code: string) => ({ pk: `PAIR#${code}`, sk: META });

export type Rooms = 'all' | string[];
export const targets = (rooms: Rooms | undefined, room: string) =>
  rooms === undefined || rooms === 'all' || rooms.includes(room);
