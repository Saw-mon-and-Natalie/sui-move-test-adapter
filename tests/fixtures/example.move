#[test_only]
module example::one {
    /* /* nested */ #[test] fun bogus() {} */
    const MSG: vector<u8> = b"#[test] fun fake() { \" }";
    #[test_only] fun helper() {}
    #[test(
        account = @0x1
    )]
    #[expected_failure(abort_code = 1)]
    public fun first(account: signer) { abort 1 }
    // #[test]
    fun hidden() {}
    #[test] fun first_more() {}
}
module example::two {
    #[expected_failure, test] fun second() { abort 0 }
}
