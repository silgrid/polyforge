// Node 24 APIs the type check meets that the client's @types/node 22 (the types it borrows, README "Type checking")
// does not declare. Delete an entry once those types declare it; delete the file once they are Node 24's.
import 'node:test';

declare global {
  /** Node 24's fetch (undici 7) takes a request cache mode; the page transport (ui/kit requests/page-transport.ts) sets `no-store`. */
  interface RequestInit {
    cache?: 'default' | 'force-cache' | 'no-cache' | 'no-store' | 'only-if-cached' | 'reload';
  }
}

declare module 'node:test' {
  namespace test {
    interface MockTracker {
      /** Node 24.3: replaces a property's value for the test and restores it afterwards. */
      property<MockedObject extends object, PropertyName extends keyof MockedObject>(
        object: MockedObject, property: PropertyName, value?: MockedObject[PropertyName]): MockedObject;
    }
  }
}
