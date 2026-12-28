// Node 24 APIs that @types/node 22 does not declare: delete an entry once it does.
import 'node:test';

declare global {
  interface RequestInit {
    cache?: 'default' | 'force-cache' | 'no-cache' | 'no-store' | 'only-if-cached' | 'reload';
  }
}

declare module 'node:test' {
  namespace test {
    interface MockTracker {
      property<MockedObject extends object, PropertyName extends keyof MockedObject>(
        object: MockedObject, property: PropertyName, value?: MockedObject[PropertyName]): MockedObject;
    }
  }
}
