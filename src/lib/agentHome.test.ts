    // `online` now means "ran in the last 24h", so the label is Active, not Ready.
    expect(h.status).toMatchObject({ tone: 'ok', label: 'Active' });