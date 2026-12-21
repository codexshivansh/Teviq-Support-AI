const maxStoredInteger = (1n << 63n) - 1n;

function storedInteger(value, field, minimum = 0n) {
  if (typeof value !== 'bigint' &&
      !(typeof value === 'number' && Number.isSafeInteger(value)) &&
      !(typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value) && value.trim() === value)) {
    throw new TypeError(`${field} must be an exact integer`);
  }
  const integer = BigInt(value);
  if (integer < minimum || integer > maxStoredInteger) {
    throw new RangeError(`${field} is outside the supported accounting range`);
  }
  return integer;
}

function createPostpaidValuation({ rateVersion, currency, amountMinor, tokenQuantity }) {
  if (typeof rateVersion !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(rateVersion) ||
      rateVersion.trim() !== rateVersion) {
    throw new TypeError('Expected an immutable rate version');
  }
  if (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)) {
    throw new TypeError('Expected an uppercase three-letter currency code');
  }
  const rateMinor = storedInteger(amountMinor, 'amountMinor', 1n);
  const rateTokens = storedInteger(tokenQuantity, 'tokenQuantity', 1n);

  function valueUsage(tokens) {
    const numerator = storedInteger(tokens, 'tokens') * rateMinor;
    if (numerator > maxStoredInteger * rateTokens) {
      throw new RangeError('Usage value is outside the supported accounting range');
    }
    return {
      wholeMinor: numerator / rateTokens,
      remainderNumerator: numerator % rateTokens,
      remainderDenominator: rateTokens
    };
  }

  function checkExposure({ cap, accruedTokens, reservedTokens, requestedTokens }) {
    if (cap?.currency !== currency || cap.rateVersion !== rateVersion) {
      throw new Error('Postpaid cap must match the rate currency and version');
    }
    const capMinor = storedInteger(cap.amountMinor, 'cap.amountMinor');
    const projectedTokens = storedInteger(accruedTokens, 'accruedTokens') +
      storedInteger(reservedTokens, 'reservedTokens') + storedInteger(requestedTokens, 'requestedTokens');
    if (projectedTokens > maxStoredInteger) {
      throw new RangeError('Projected tokens are outside the supported accounting range');
    }
    return {
      fitsCap: projectedTokens * rateMinor <= capMinor * rateTokens,
      projectedTokens
    };
  }

  return Object.freeze({ valueUsage, checkExposure });
}

module.exports = { createPostpaidValuation };
