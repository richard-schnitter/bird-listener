/**
 * The shared database that groups use (Google Firebase, Cloud Firestore).
 * This only says which project to talk to; it is not a secret. What protects a
 * group is its invite code (see firestore.rules).
 * Leave it empty and the app works as before, without groups.
 */
export const FIREBASE = {
  projectId: 'bird-listener-33624c',
};
