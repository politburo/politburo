# What can the page remember between hints? (#635 part 4)

Keep a [signed value in the tab](../design/web-view.md#signed-page-lifetime) so that a quiet page needs no server object, expiry alarm or periodic read. Bind it to the viewer, session, filter and page, and keep at most 50 keys beyond the rows shown. When these keys cannot prove the next row, show the proved prefix and offer an explicit Refresh.

The local lead decided the [snapshot](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) and [gap handling](https://github.com/politburo/politburo/issues/635#issuecomment-8291993747) on 1 Jan 2027 UTC.
