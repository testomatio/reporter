const { Section } = require('codeceptjs/steps');

Feature('Within Demo @within');

Scenario('Steps inside within', async ({ I }) => {
  I.expectEqual(1, 1);
  await within('.modal', () => {
    I.expectEqual(2, 2);
    I.expectEqual(3, 3);
  });
  I.expectEqual(4, 4);
});

Scenario('Two within blocks with the same locator @within-twice', async ({ I }) => {
  await within('.modal', () => {
    I.expectEqual(1, 1);
  });
  await within('.modal', () => {
    I.expectEqual(2, 2);
  });
});

Scenario('Within inside section @within-section', async ({ I }) => {
  Section('Outer');
  I.expectEqual(1, 1);
  await within('.modal', () => {
    I.expectEqual(2, 2);
  });
  Section();
  I.expectEqual(3, 3);
});

Scenario('Failing step inside within @within-fail', async ({ I }) => {
  await within('.modal', () => {
    I.expectEqual(2, 3);
  });
});
