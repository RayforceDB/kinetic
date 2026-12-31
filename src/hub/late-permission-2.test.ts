import {test} from 'bun:test';
import cases from './late-permission.cases';
import {part} from './testing';

cases(part(test,2,3));
