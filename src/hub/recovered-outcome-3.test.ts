import {test} from 'bun:test';
import cases from './recovered-outcome.cases';
import {part} from './testing';

cases(part(test,3,3));
